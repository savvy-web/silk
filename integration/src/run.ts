/**
 * Runs scenarios against their test repositories: one at a time per repository, repositories in parallel, cleanup
 * always.
 */
import type { CheckRunRef } from "@effected/github";
import { Effect } from "effect";
import type { PhaseName, PhaseReport } from "./evaluate.js";
import { evaluateChecks, onlyUnfinished, pendingReport } from "./evaluate.js";
import type { CloseOutcome } from "./host.js";
import { ScenarioHost } from "./host.js";
import type { LoadedScenario } from "./load.js";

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

/** One scenario's verdicts, and what its cleanup managed when it opened a PR. */
export interface ScenarioReport {
	readonly scenario: string;
	readonly repo: string;
	readonly phases: ReadonlyArray<PhaseReport>;
	readonly cleanup?: CloseOutcome;
}

/** A whole run. `failed` counts scenarios with a failed phase or an unfinished cleanup; `pending` counts phases. */
export interface RunReport {
	readonly runId: string;
	readonly scenarios: ReadonlyArray<ScenarioReport>;
	readonly failed: number;
	readonly pending: number;
}

const LATER: ReadonlyArray<PhaseName> = ["releasePr", "publish", "update"];

const laterPhases = (loaded: LoadedScenario): Array<PhaseReport> =>
	LATER.map((name) => {
		const phase = loaded.scenario.phases[name];
		// Only the checks phase can run today; an active later phase is a scenario the runner cannot judge yet.
		return phase._tag === "pending"
			? pendingReport(name, phase.reason)
			: { phase: name, status: "fail", reason: "the runner cannot drive this phase yet", expectations: [] };
	});

const runOne = (loaded: LoadedScenario, runId: string): Effect.Effect<ScenarioReport, never, ScenarioHost> =>
	Effect.gen(function* () {
		const { scenario, repository } = loaded;
		const base = { scenario: scenario.name, repo: repository.fullName };
		const checks = scenario.phases.checks;
		if (checks._tag === "pending") {
			return { ...base, phases: [pendingReport("checks", checks.reason), ...laterPhases(loaded)] };
		}
		const host = yield* ScenarioHost;
		const branch = `scenario/${scenario.name}/${runId}`;
		const opened = yield* Effect.result(
			host.openRun(repository, {
				branch,
				title: scenario.trigger.title,
				message: scenario.trigger.commitMessage,
				overlay: loaded.overlay,
				signoff: scenario.trigger.signoff ?? true,
			}),
		);
		if (opened._tag === "Failure") {
			const failed: PhaseReport = { phase: "checks", status: "fail", reason: opened.failure.message, expectations: [] };
			return { ...base, phases: [failed, ...laterPhases(loaded)] };
		}
		const { prNumber, headSha } = opened.success;
		const deadline = `${checks.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS} seconds` as const;
		const worthWaiting = (runs: ReadonlyArray<CheckRunRef>) => onlyUnfinished(checks.expect, headSha, runs);
		const verdict = yield* host.awaitChecks(repository, headSha, deadline, worthWaiting).pipe(
			Effect.map(({ runs, late }): PhaseReport => {
				const report = evaluateChecks(checks.expect, headSha, runs);
				return late.length === 0 ? report : { ...report, late };
			}),
			Effect.catch((error) =>
				Effect.succeed<PhaseReport>({ phase: "checks", status: "fail", reason: error.message, expectations: [] }),
			),
			Effect.onInterrupt(() => host.closeRun(repository, prNumber, branch)),
		);
		const cleanup = yield* host.closeRun(repository, prNumber, branch);
		return { ...base, phases: [verdict, ...laterPhases(loaded)], cleanup };
	});

const failedScenario = (report: ScenarioReport): boolean =>
	report.phases.some((phase) => phase.status === "fail") ||
	(report.cleanup !== undefined && report.cleanup.error !== undefined);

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
		const byRepo = yield* Effect.forEach(
			[...groups.values()],
			(group) => Effect.forEach(group, (loaded) => runOne(loaded, runId)),
			{ concurrency: "unbounded" },
		);
		const order = new Map(scenarios.map((loaded, index) => [loaded.scenario.name, index]));
		const reports = byRepo.flat().sort((a, b) => (order.get(a.scenario) ?? 0) - (order.get(b.scenario) ?? 0));
		return {
			runId,
			scenarios: reports,
			failed: reports.filter(failedScenario).length,
			pending: reports.flatMap((r) => r.phases).filter((p) => p.status === "pending").length,
		};
	});
