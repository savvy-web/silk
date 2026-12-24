/**
 * Runs scenarios against their test repositories: one at a time per repository, repositories in parallel, cleanup
 * always. A scenario drives a pull request, or, for the release scenario, commits changesets to `main`.
 */
import type { CheckRunRef } from "@effected/github";
import { Effect, Exit } from "effect";
import type { AgainReport, CommitReport, PhaseName, PhaseReport } from "./evaluate.js";
import {
	evaluateChecks,
	evaluateClose,
	evaluateRelease,
	newestByName,
	onlyUnfinished,
	pendingReport,
} from "./evaluate.js";
import type { CloseOutcome, DeadlineExpired, HostError, ReleaseRead } from "./host.js";
import { SUPERSEDED_TITLE, ScenarioHost } from "./host.js";
import type { LoadedScenario, OverlayFile } from "./load.js";
import { RUN_MARKER } from "./load.js";
import type { TestRepository } from "./repos.js";
import type { Expectation, FollowingExpectation, LaterPhase, Trigger } from "./scenario.js";

/**
 * The run id in branch names: the Actions run id and attempt, so a re-run never reuses an earlier attempt's branch, or
 * the clock outside Actions.
 */
export const runIdFrom = (env: Readonly<Record<string, string | undefined>>, nowMs: number): string =>
	env.GITHUB_RUN_ID !== undefined && env.GITHUB_RUN_ID !== ""
		? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`
		: String(nowMs);

/** How long a phase waits for the bot unless its scenario says otherwise. */
export const DEFAULT_DEADLINE_SECONDS = 600;

/** How long to wait for a release pull request to close when the wait is not itself being judged. */
const CLOSE_WAIT = "180 seconds";

/** What the release scenario's cleanup left on the repository. */
export interface MainCleanup {
	/** No `.changeset/scenario-*.md` is left on `main`. */
	readonly changesetsRemoved: boolean;
	/** A release pull request is still open, or whether one is could not be read. */
	readonly releaseOpen: boolean;
	readonly error?: string;
}

/** One scenario's verdicts, and what its cleanup managed when it opened a PR or committed to `main`. */
export interface ScenarioReport {
	readonly scenario: string;
	readonly repo: string;
	readonly phases: ReadonlyArray<PhaseReport>;
	readonly cleanup?: CloseOutcome;
	readonly main?: MainCleanup;
}

/** A whole run. `failed` counts scenarios with a failed phase or an unfinished cleanup; `pending` counts phases. */
export interface RunReport {
	readonly runId: string;
	readonly scenarios: ReadonlyArray<ScenarioReport>;
	readonly failed: number;
	readonly pending: number;
}

const LATER: ReadonlyArray<"releasePr" | "publish" | "update"> = ["releasePr", "publish", "update"];

const laterPhases = (loaded: LoadedScenario): Array<PhaseReport> =>
	LATER.map((name) => {
		const phase = loaded.scenario.phases[name];
		// Only the checks phase can run today; an active later phase is a scenario the runner cannot judge yet.
		return phase._tag === "pending"
			? pendingReport(name, phase.reason)
			: { phase: name, status: "fail", reason: "the runner cannot drive this phase yet", expectations: [] };
	});

const runMarker = (runId: string, scenario: string): OverlayFile => ({
	path: RUN_MARKER,
	content: `run: ${runId}\nscenario: ${scenario}\n`,
	mode: "100644",
});

const notRun = (reason: string): AgainReport => ({ status: "not run", reason, expectations: [] });

const failedCommit = (reason: string): CommitReport => ({ status: "fail", reason, expectations: [] });

/** Why a release commit's checks did not count: it is not the commit's own failure. */
const SUPERSEDED_REASON = "the bot superseded checks on the commit: another commit landed on main";

/**
 * Waits for the bot's checks on one commit and judges them. With `supersededReason`, a failure with a check titled as
 * superseded carries it.
 */
const judgeCommit = (
	repository: TestRepository,
	headSha: string,
	expect: FollowingExpectation,
	deadlineSeconds: number,
	before: ReadonlyArray<CheckRunRef> = [],
	supersededReason?: string,
): Effect.Effect<CommitReport, never, ScenarioHost> =>
	Effect.gen(function* () {
		const host = yield* ScenarioHost;
		const worthWaiting = (runs: ReadonlyArray<CheckRunRef>) => onlyUnfinished(expect, headSha, runs, before);
		return yield* host.awaitChecks(repository, headSha, `${deadlineSeconds} seconds`, worthWaiting).pipe(
			Effect.map(({ runs, late }): CommitReport => {
				const judged = evaluateChecks(expect, headSha, runs, before);
				const report = late.length === 0 ? judged : { ...judged, late };
				const superseded = [...newestByName(runs).values()].some((run) => run.output?.title === SUPERSEDED_TITLE);
				return supersededReason !== undefined && superseded && report.status === "fail"
					? { ...report, reason: supersededReason }
					: report;
			}),
			Effect.catch((error) => Effect.succeed(failedCommit(error.message))),
		);
	});

/** The commit that takes every scenario changeset off `main`. */
const removal = (message: string) => ({ message, add: [], removeScenarioChangesets: true });

/**
 * Removes every scenario changeset from `main`, then makes sure the release pull request is gone too. Never fails: it
 * reports.
 */
const cleanMain = (repository: TestRepository, message: string): Effect.Effect<MainCleanup, never, ScenarioHost> =>
	Effect.gen(function* () {
		const host = yield* ScenarioHost;
		const removed = yield* Effect.result(host.commitToMain(repository, removal(message)));
		const open = yield* Effect.result(
			Effect.gen(function* () {
				const number = yield* host.findRelease(repository);
				if (number === undefined) return false;
				// With the changesets still there the bot keeps the pull request: nothing to wait for.
				if (removed._tag === "Failure") return true;
				const read = yield* host.awaitNoRelease(repository, { number, deadline: CLOSE_WAIT });
				return read.state === "open";
			}),
		);
		const releaseOpen = open._tag === "Failure" || open.success;
		const errors = [
			removed._tag === "Failure" ? `remove the changesets: ${removed.failure.message}` : undefined,
			open._tag === "Failure" ? `the release pull request: ${open.failure.message}` : undefined,
			open._tag === "Success" && open.success ? "a release pull request is still open" : undefined,
		].filter((e): e is string => e !== undefined);
		const outcome = { changesetsRemoved: removed._tag === "Success", releaseOpen };
		return errors.length === 0 ? outcome : { ...outcome, error: errors.join("; ") };
	});

/** The message of the commit that sweeps a marked repository before its first scenario. */
const SWEEP_MESSAGE = "chore: remove leftover scenario changesets";

/**
 * A killed run can leave changesets on `main` and a release pull request open: both go before any scenario of the
 * repository starts. The pull request is waited for even with no changeset left, since it can still be closing.
 */
const sweepMain = (repository: TestRepository) =>
	Effect.gen(function* () {
		const host = yield* ScenarioHost;
		yield* host.commitToMain(repository, removal(SWEEP_MESSAGE));
		const number = yield* host.findRelease(repository);
		// Best effort: a release phase judges the pull request itself.
		if (number !== undefined) {
			yield* Effect.ignore(host.awaitNoRelease(repository, { number, deadline: CLOSE_WAIT }));
		}
	});

/** The report of a scenario that was not driven because its repository could not be swept. */
const unswept = ({ scenario, repository }: LoadedScenario, reason: string): ScenarioReport => {
	const later = (["releasePr", "publish", "update", "close"] as const).flatMap((name): Array<PhaseReport> => {
		const phase = scenario.phases[name];
		if (phase === undefined) return [];
		return phase._tag === "pending"
			? [pendingReport(name, phase.reason)]
			: [{ phase: name, status: "not run", reason: "the checks phase failed", expectations: [] }];
	});
	return {
		scenario: scenario.name,
		repo: repository.fullName,
		phases: [{ phase: "checks", ...failedCommit(reason) }, ...later],
	};
};

/** One repository's scenarios in turn, after sweeping its `main` when the runner may commit there. */
const runGroup = (group: ReadonlyArray<LoadedScenario>, runId: string) =>
	Effect.gen(function* () {
		const repository = group[0]?.repository;
		if (repository?.mainWrites === true) {
			const swept = yield* Effect.result(sweepMain(repository));
			if (swept._tag === "Failure") {
				const reason = `removing the changesets an earlier run left: ${swept.failure.message}`;
				return group.map((loaded) => unswept(loaded, reason));
			}
		}
		return yield* Effect.forEach(group, (loaded) => runOne(loaded, runId));
	});

const deadlineOf = (phase: LaterPhase | undefined): `${number} seconds` =>
	`${(phase?._tag === "active" ? phase.deadlineSeconds : undefined) ?? DEFAULT_DEADLINE_SECONDS} seconds`;

/**
 * The release scenario: a changeset to `main`, then a second, then their removal, judging the release pull request
 * after each. A phase that fails leaves the later ones not run; the changesets are removed whatever happens. It merges
 * nothing.
 */
const runRelease = (
	loaded: LoadedScenario,
	trigger: Extract<Trigger, { readonly _tag: "push-main" }>,
): Effect.Effect<ScenarioReport, never, ScenarioHost> =>
	Effect.gen(function* () {
		const host = yield* ScenarioHost;
		const { scenario, repository } = loaded;
		const { checks, releasePr, publish, update, close } = scenario.phases;
		const paths = (files: ReadonlyArray<OverlayFile>) => files.map((file) => file.path);

		let blocked: PhaseName | undefined;
		const phase = (name: PhaseName, judge: Effect.Effect<CommitReport, HostError | DeadlineExpired, ScenarioHost>) =>
			Effect.gen(function* () {
				if (blocked !== undefined) {
					const reason = `the ${blocked} phase failed`;
					return { phase: name, status: "not run", reason, expectations: [] } satisfies PhaseReport;
				}
				const report = yield* judge.pipe(Effect.catch((error) => Effect.succeed(failedCommit(error.message))));
				if (report.status === "fail") blocked = name;
				return { phase: name, ...report } satisfies PhaseReport;
			});

		// What each phase leaves for the next; a phase that did not set them blocks every later one.
		let mainSha = "";
		let release: ReleaseRead | undefined;
		const commit = (message: string, add: ReadonlyArray<OverlayFile>) =>
			host.commitToMain(repository, { message, add, removeScenarioChangesets: false });

		const judgeAll = Effect.gen(function* () {
			const first = yield* phase(
				"checks",
				Effect.gen(function* () {
					// The scenario's decoding allows no other form here.
					if (checks._tag !== "active" || !("expect" in checks)) return failedCommit("no checks to expect");
					mainSha = (yield* commit(trigger.commitMessage, loaded.overlay)).headSha;
					const deadline = checks.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS;
					return yield* judgeCommit(repository, mainSha, checks.expect, deadline, [], SUPERSEDED_REASON);
				}),
			);
			const opened = yield* phase(
				"releasePr",
				Effect.gen(function* () {
					release = yield* host.awaitRelease(repository, { mainSha, deadline: deadlineOf(releasePr) });
					return evaluateRelease({ read: release, mainSha, changesets: paths(loaded.overlay) });
				}),
			);
			const updated = yield* phase(
				"update",
				Effect.gen(function* () {
					const previous = release;
					mainSha = (yield* commit(trigger.againMessage, loaded.overlayAgain)).headSha;
					release = yield* host.awaitRelease(repository, { mainSha, deadline: deadlineOf(update) });
					const changesets = [...new Set([...paths(loaded.overlay), ...paths(loaded.overlayAgain)])];
					return evaluateRelease({
						read: release,
						mainSha,
						changesets,
						...(previous === undefined ? {} : { previous }),
					});
				}),
			);
			const phases: Array<PhaseReport> = [
				first,
				opened,
				publish._tag === "pending"
					? pendingReport("publish", publish.reason)
					: { phase: "publish", status: "fail", reason: "the runner cannot drive this phase yet", expectations: [] },
				updated,
			];
			if (close === undefined) return phases;
			const closed = yield* phase(
				"close",
				Effect.gen(function* () {
					const removed = yield* host.commitToMain(repository, removal(trigger.removeMessage));
					if (!removed.changed) return failedCommit("main had no scenario changesets left to remove");
					const read = yield* host.awaitNoRelease(repository, {
						number: release?.number ?? 0,
						mainSha: removed.headSha,
						deadline: deadlineOf(close),
					});
					return evaluateClose(read);
				}),
			);
			return [...phases, closed];
		});

		// Cleanup cannot be interrupted, and runs once whether judging ends, dies or is interrupted.
		return yield* Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const judged = yield* Effect.exit(restore(judgeAll));
				const main = yield* cleanMain(repository, trigger.removeMessage);
				if (Exit.isFailure(judged)) return yield* Effect.failCause(judged.cause);
				return { scenario: scenario.name, repo: repository.fullName, phases: judged.value, main };
			}),
		);
	});

const runOne = (loaded: LoadedScenario, runId: string): Effect.Effect<ScenarioReport, never, ScenarioHost> =>
	Effect.gen(function* () {
		const { scenario, repository } = loaded;
		const { trigger } = scenario;
		if (trigger._tag === "push-main") return yield* runRelease(loaded, trigger);
		const base = { scenario: scenario.name, repo: repository.fullName };
		const checks = scenario.phases.checks;
		if (checks._tag === "pending") {
			return { ...base, phases: [pendingReport("checks", checks.reason), ...laterPhases(loaded)] };
		}
		const host = yield* ScenarioHost;
		const branch = `scenario/${scenario.name}/${runId}`;
		const signoff = trigger.signoff ?? true;
		const opened = yield* Effect.result(
			host.openRun(repository, {
				branch,
				title: trigger.title,
				message: trigger.commitMessage,
				overlay: [...loaded.overlay, runMarker(runId, scenario.name)],
				signoff,
			}),
		);
		const again = checks.again;
		if (opened._tag === "Failure") {
			const failed: PhaseReport = { phase: "checks", ...failedCommit(opened.failure.message) };
			const phase = again === undefined ? failed : { ...failed, again: notRun("the pull request was not opened") };
			return { ...base, phases: [phase, ...laterPhases(loaded)] };
		}
		const { prNumber, headSha } = opened.success;
		const deadlineSeconds = checks.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS;
		const push = (commitMessage: string) => ({
			branch,
			headSha,
			message: commitMessage,
			overlay: loaded.overlayAgain,
			signoff,
		});
		const judgeInTurn = (expect: Expectation, next: { commitMessage: string; expect: Expectation } | undefined) =>
			Effect.gen(function* () {
				const first = yield* judgeCommit(repository, headSha, expect, deadlineSeconds);
				const report: PhaseReport = { phase: "checks", ...first };
				if (next === undefined) return report;
				if (first.status === "fail") return { ...report, again: notRun("the first commit failed") };
				const second = yield* host.pushAgain(repository, push(next.commitMessage)).pipe(
					Effect.flatMap((pushed) => judgeCommit(repository, pushed.headSha, next.expect, deadlineSeconds)),
					Effect.catch((error) => Effect.succeed(failedCommit(error.message))),
				);
				return { ...report, status: second.status, again: second };
			});
		// The first commit is superseded, so only the second is judged, against what the first showed at the push.
		const judgeFollowing = (next: {
			commitMessage: string;
			whileRunning: ReadonlyArray<string>;
			expect: FollowingExpectation;
		}) => {
			const whileRunning = { names: next.whileRunning, deadline: `${deadlineSeconds} seconds` as const };
			return host.pushAgain(repository, { ...push(next.commitMessage), whileRunning }).pipe(
				Effect.matchEffect({
					onFailure: (error) =>
						Effect.succeed<PhaseReport>({
							phase: "checks",
							...failedCommit(error.message),
							again: notRun("the second commit was not pushed"),
						}),
					onSuccess: (pushed) =>
						judgeCommit(repository, pushed.headSha, next.expect, deadlineSeconds, pushed.before).pipe(
							Effect.map(
								(second): PhaseReport => ({
									phase: "checks",
									status: second.status,
									expectations: [],
									superseded: next.whileRunning,
									again: second,
								}),
							),
						),
				}),
			);
		};
		const judged = "expect" in checks ? judgeInTurn(checks.expect, checks.again) : judgeFollowing(checks.again);
		// `onError` covers a defect as well as an interrupt; after it the failure propagates, so the run is closed once.
		const verdict = yield* judged.pipe(Effect.onError(() => host.closeRun(repository, prNumber, branch)));
		const cleanup = yield* host.closeRun(repository, prNumber, branch);
		return { ...base, phases: [verdict, ...laterPhases(loaded)], cleanup };
	});

const failedScenario = (report: ScenarioReport): boolean =>
	report.phases.some((phase) => phase.status === "fail" || phase.status === "not run") ||
	report.cleanup?.error !== undefined ||
	report.main?.error !== undefined;

/** Runs every scenario and reports each phase; never fails, so every scenario's verdict reaches the report. */
export const runScenarios = (
	scenarios: ReadonlyArray<LoadedScenario>,
	runId: string,
): Effect.Effect<RunReport, never, ScenarioHost> =>
	Effect.gen(function* () {
		const groups = new Map<string, Array<LoadedScenario>>();
		for (const loaded of scenarios) {
			const group = groups.get(loaded.repository.fullName) ?? [];
			group.push(loaded);
			groups.set(loaded.repository.fullName, group);
		}
		const byRepo = yield* Effect.forEach([...groups.values()], (group) => runGroup(group, runId), {
			concurrency: "unbounded",
		});
		const order = new Map(scenarios.map((loaded, index) => [loaded.scenario.name, index]));
		const reports = byRepo.flat().sort((a, b) => (order.get(a.scenario) ?? 0) - (order.get(b.scenario) ?? 0));
		return {
			runId,
			scenarios: reports,
			failed: reports.filter(failedScenario).length,
			pending: reports.flatMap((r) => r.phases).filter((p) => p.status === "pending").length,
		};
	});
