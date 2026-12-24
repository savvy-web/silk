/**
 * The GitHub side of a scenario run: open a PR from one commit on `main`, wait for the bot's verdict, close it again.
 * For the release scenario it instead commits changesets to `main` and watches the bot's release pull request.
 *
 * Built on the kit's GitHub services. Every call names its repository, so one host serves every test repository.
 */
import { NodeCrypto, NodeHttpClient } from "@effect/platform-node";
import type { CheckRunRef } from "@effected/github";
import {
	CheckRun,
	FileContent,
	FileDeletion,
	GitBranch,
	GitCommit,
	GitHubApp,
	GitHubClient,
	GitHubContent,
	GitHubError,
	PullRequest,
	Repo,
	RepoRef,
} from "@effected/github";
import type { Duration } from "effect";
import { Clock, Config, Context, Duration as D, Data, Effect, Layer, Schedule, Schema } from "effect";
import type { LateCheck } from "./evaluate.js";
import { newestByName, observedOf } from "./evaluate.js";
import type { OverlayFile } from "./load.js";
import type { TestRepository } from "./repos.js";
import { SCENARIO_CHANGESET } from "./repos.js";

/** The name of the bot's overall check run; the bot has answered once it completes. */
export const OVERALL_CHECK = "Savvy Web";

/** The bot's check for the release pull request, on the `main` commit that changes it. */
export const RELEASE_CHECK = "Release Pull Request";

/** The branch the bot keeps the release pull request on. */
export const RELEASE_BRANCH = "changeset-release/main";

/** GitHub lists at most this many files of a commit in one answer. */
const COMMIT_FILES_PAGE = 300;

/** The title the bot gives a check it gave up because a newer push replaced its commit. */
export const SUPERSEDED_TITLE = "Superseded";

/** The one field read from a repository's `package.json`. */
const decodeVersion = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.String })));

const READ_RETRY = { times: 2, schedule: Schedule.spaced("2 seconds") } as const;

/** How long to keep reading after Savvy Web completes, for the bot's other checks to complete too. */
const SETTLE_MS = 30_000;

/**
 * How much longer to read after that, while an open check is all that stands between the run and a pass. The bot can
 * put a finished check back to in progress, and repairs it with a re-check 60 seconds later.
 */
const EXTRA_MS = 90_000;

/** The whole wait for an open check, from when Savvy Web first completed. */
const WINDOW_MS = SETTLE_MS + EXTRA_MS;

/** A GitHub call the run needed failed. */
export class HostError extends Data.TaggedError("HostError")<{ readonly step: string; readonly reason: string }> {
	override get message(): string {
		return `HostError: ${this.step}: ${this.reason}`;
	}
}

/** The bot's overall check run did not complete before the deadline. */
export class DeadlineExpired extends Data.TaggedError("DeadlineExpired")<{ readonly waitedSeconds: number }> {
	override get message(): string {
		return `DeadlineExpired: no result from the bot by ${this.waitedSeconds}s`;
	}
}

/** A check by name, with what it was last seen as. */
export interface CheckState {
	readonly name: string;
	readonly observed: string;
}

const listStates = (checks: ReadonlyArray<CheckState>): string =>
	checks.map(({ name, observed }) => `${name} (${observed})`).join(", ");

/** A check the second commit was to be pushed over completed first, so the push would prove nothing. */
export class CheckEndedBeforePush extends Data.TaggedError("CheckEndedBeforePush")<{
	readonly ended: ReadonlyArray<CheckState>;
}> {
	override get message(): string {
		return `CheckEndedBeforePush: ${listStates(this.ended)} completed before the second commit could be pushed`;
	}
}

/** The checks the second commit was to be pushed over were not all in progress by the deadline. */
export class ChecksNotRunning extends Data.TaggedError("ChecksNotRunning")<{
	readonly waitedSeconds: number;
	readonly waiting: ReadonlyArray<CheckState>;
}> {
	override get message(): string {
		return `ChecksNotRunning: not in progress by ${this.waitedSeconds}s: ${listStates(this.waiting)}`;
	}
}

/** What a run's PR is made from. */
export interface OpenRunInput {
	readonly branch: string;
	readonly title: string;
	readonly message: string;
	readonly overlay: ReadonlyArray<OverlayFile>;
	readonly signoff: boolean;
}

/** A second commit for a run's branch. */
export interface PushAgainInput {
	readonly branch: string;
	/** The branch's head: the new commit's parent, and the source of its tree. */
	readonly headSha: string;
	readonly message: string;
	/** The files the commit adds or replaces; empty to commit the head's tree again. */
	readonly overlay: ReadonlyArray<OverlayFile>;
	readonly signoff: boolean;
	/** Move the branch only once every named check of `headSha` is in progress, waiting at most `deadline`. */
	readonly whileRunning?: { readonly names: ReadonlyArray<string>; readonly deadline: Duration.Input };
}

/** The second commit, and what the first showed when it was pushed over. */
export interface PushedAgain {
	readonly headSha: string;
	/** The bot's check runs on the first commit as last read before the branch moved; empty without `whileRunning`. */
	readonly before: ReadonlyArray<CheckRunRef>;
}

/** The bot's check runs as last read, and the checks the run had to wait extra time for. */
export interface ChecksRead {
	readonly runs: ReadonlyArray<CheckRunRef>;
	readonly late: ReadonlyArray<LateCheck>;
}

/** What cleanup managed; `error` names what it could not do. */
export interface CloseOutcome {
	readonly prClosed: boolean;
	readonly branchDeleted: boolean;
	readonly error?: string;
}

/** A commit for the `main` of a repository marked for it. */
export interface CommitToMainInput {
	/** The message, without the sign-off: the host always adds it. */
	readonly message: string;
	/** The changesets to add; each path must be `.changeset/scenario-*.md`. */
	readonly add: ReadonlyArray<OverlayFile>;
	/** Whether to remove every `.changeset/scenario-*.md` on `main`, apart from the ones added. */
	readonly removeScenarioChangesets: boolean;
}

/** What the commit did; `headSha` is `main`'s head either way. */
export interface MainCommit {
	readonly headSha: string;
	/** False when there was nothing to add or remove, so no commit was made. */
	readonly changed: boolean;
}

/** The release pull request and its head commit, as read once the head sits on the awaited commit. */
export interface ReleaseRead {
	readonly number: number;
	readonly title: string;
	readonly headSha: string;
	readonly parents: ReadonlyArray<string>;
	readonly verified: boolean;
	/** The head commit's author on GitHub; empty when GitHub names none. */
	readonly authorLogin: string;
	/** The `package.json` version on the head commit. */
	readonly version: string;
	/** The `package.json` version on the awaited `main` commit. */
	readonly mainVersion: string;
	readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
}

/** What became of a release pull request. */
export interface NoReleaseRead {
	readonly state: "open" | "closed";
	readonly merged: boolean;
	readonly branchGone: boolean;
}

/** The host's operations. */
export interface ScenarioHostShape {
	readonly openRun: (
		repo: TestRepository,
		input: OpenRunInput,
	) => Effect.Effect<{ readonly prNumber: number; readonly headSha: string }, HostError>;
	/**
	 * Commits the head's tree, with the overlay's files, on top of it and moves the run's branch there. With
	 * `whileRunning`, the branch moves only while the named checks run: one that completes first, or one still not in
	 * progress at the deadline, fails and leaves the branch where it is.
	 */
	readonly pushAgain: (
		repo: TestRepository,
		input: PushAgainInput,
	) => Effect.Effect<PushedAgain, HostError | CheckEndedBeforePush | ChecksNotRunning>;
	/**
	 * Reads the bot's check runs on `headSha` until `Savvy Web` completes and the others complete too. It waits 30
	 * seconds for the others, then 90 more while `worthWaiting` holds. Fails if the deadline passes before `Savvy Web`
	 * first completes; if it is put back to in progress and is still open at the deadline, returns the runs as they are.
	 */
	readonly awaitChecks: (
		repo: TestRepository,
		headSha: string,
		deadline: Duration.Input,
		worthWaiting: (runs: ReadonlyArray<CheckRunRef>) => boolean,
	) => Effect.Effect<ChecksRead, HostError | DeadlineExpired>;
	/** Closes the PR, then deletes the branch, attempting both whatever the first did. Never fails: it reports. */
	readonly closeRun: (repo: TestRepository, prNumber: number, branch: string) => Effect.Effect<CloseOutcome>;
	/**
	 * Commits to `main` through the Git API, signed off, and moves `main` there without force: it fails when `main`
	 * moved meanwhile. Only for a repository marked for it, and only `.changeset/scenario-*.md`.
	 */
	readonly commitToMain: (repo: TestRepository, input: CommitToMainInput) => Effect.Effect<MainCommit, HostError>;
	/** The number of the open release pull request, if there is one. */
	readonly findRelease: (repo: TestRepository) => Effect.Effect<number | undefined, HostError>;
	/**
	 * Reads until the open release pull request's head has `mainSha` as its only parent. Fails at once when the bot's
	 * `Savvy Web` or `Release Pull Request` check on `mainSha` concluded anything but success.
	 */
	readonly awaitRelease: (
		repo: TestRepository,
		input: { readonly mainSha: string; readonly deadline: Duration.Input },
	) => Effect.Effect<ReleaseRead, HostError | DeadlineExpired>;
	/**
	 * Reads until the release pull request is merged, or closed with its branch gone. At the deadline a closed one is
	 * answered as it stands and an open one fails. With `mainSha`, fails at once when the bot cancelled that commit's
	 * checks, since another push replaced it.
	 */
	readonly awaitNoRelease: (
		repo: TestRepository,
		input: { readonly number: number; readonly mainSha?: string; readonly deadline: Duration.Input },
	) => Effect.Effect<NoReleaseRead, HostError | DeadlineExpired>;
}

/** How the host talks to the bot. */
export interface ScenarioHostOptions {
	/** The staging bot App's id: only its check runs are read. */
	readonly botAppId: number;
	/** The DCO trailer the runner's commits carry. */
	readonly signoff: string;
	/** How long to wait between reads of the check runs. */
	readonly pollInterval: Duration.Input;
}

const step =
	(name: string) =>
	<A, R>(effect: Effect.Effect<A, unknown, R>): Effect.Effect<A, HostError, R> =>
		effect.pipe(
			Effect.mapError(
				(cause) => new HostError({ step: name, reason: cause instanceof Error ? cause.message : String(cause) }),
			),
		);

const make = (options: ScenarioHostOptions) =>
	Effect.gen(function* () {
		const branches = yield* GitBranch;
		const commits = yield* GitCommit;
		const pulls = yield* PullRequest;
		const checks = yield* CheckRun;
		const client = yield* GitHubClient;
		const contents = yield* GitHubContent;
		const interval = D.fromInputUnsafe(options.pollInterval);
		const inRepo = (repo: TestRepository) =>
			Effect.provide(Repo.layer(RepoRef.make({ owner: repo.owner, repo: repo.name })));

		const withSignoff = (message: string, signoff: boolean): string =>
			signoff ? `${message}\n\n${options.signoff}` : message;

		const createTreeWith = (baseTree: string, overlay: ReadonlyArray<OverlayFile>) =>
			commits.createTree({
				baseTree,
				changes: overlay.map((file) => new FileContent({ path: file.path, content: file.content, mode: file.mode })),
			});

		const openRun: ScenarioHostShape["openRun"] = (repo, input) =>
			Effect.gen(function* () {
				const mainSha = yield* branches.sha("main").pipe(step("read main"));
				const main = yield* commits.get(mainSha).pipe(step("read main's commit"));
				const tree = yield* createTreeWith(main.treeSha, input.overlay).pipe(step("build the tree"));
				const headSha = yield* commits
					.createCommit({ message: withSignoff(input.message, input.signoff), tree, parents: [mainSha] })
					.pipe(step("create the commit"));
				yield* branches.upsert(input.branch, headSha).pipe(step("point the branch"));
				// Without a PR, nothing downstream will delete the branch: remove it here before reporting the failure.
				const pr = yield* pulls.create({ title: input.title, head: input.branch, base: "main" }).pipe(
					step("open the pull request"),
					Effect.tapError(() => Effect.ignore(branches.delete(input.branch))),
				);
				return { prNumber: pr.number, headSha };
			}).pipe(inRepo(repo));

		/** The bot's check runs on `headSha`; needs the repository. */
		const readChecks = (headSha: string) =>
			checks.list(headSha, { appId: options.botAppId, filter: "all" }).pipe(
				// Two more tries for one read: a transient 5xx must not fail the scenario. The scenario is never re-run.
				Effect.retry(READ_RETRY),
				step("read the check runs"),
				Effect.map((runs) => runs.filter((run) => run.headSha === headSha)),
			);

		/** Reads until every named check of `headSha` is in progress at once, and returns that read. */
		const awaitRunning = (headSha: string, names: ReadonlyArray<string>, deadline: Duration.Input) =>
			Effect.gen(function* () {
				const limitMs = D.toMillis(D.fromInputUnsafe(deadline));
				const start = yield* Clock.currentTimeMillis;
				while (true) {
					const runs = yield* readChecks(headSha);
					const newest = newestByName(runs);
					const seen = names.map((name) => ({ name, run: newest.get(name) }));
					const state = ({ name, run }: (typeof seen)[number]): CheckState => ({
						name,
						observed: run === undefined ? "no check" : observedOf(run),
					});
					const ended = seen.filter(({ run }) => run?.status === "completed");
					if (ended.length > 0) return yield* new CheckEndedBeforePush({ ended: ended.map(state) });
					const waiting = seen.filter(({ run }) => run?.status !== "in_progress");
					if (waiting.length === 0) return runs;
					if ((yield* Clock.currentTimeMillis) - start >= limitMs) {
						const waitedSeconds = Math.round(limitMs / 1000);
						return yield* new ChecksNotRunning({ waitedSeconds, waiting: waiting.map(state) });
					}
					yield* Effect.sleep(interval);
				}
			});

		const pushAgain: ScenarioHostShape["pushAgain"] = (repo, input) =>
			Effect.gen(function* () {
				const parent = yield* commits.get(input.headSha).pipe(step("read the head commit"));
				const tree =
					input.overlay.length === 0
						? parent.treeSha
						: yield* createTreeWith(parent.treeSha, input.overlay).pipe(step("build the second tree"));
				const headSha = yield* commits
					.createCommit({
						message: withSignoff(input.message, input.signoff),
						tree,
						parents: [input.headSha],
					})
					.pipe(step("create the second commit"));
				// The commit is made first, so only the branch's move comes between the last read and the push.
				const before =
					input.whileRunning === undefined
						? []
						: yield* awaitRunning(input.headSha, input.whileRunning.names, input.whileRunning.deadline);
				// Reset, not upsert: a branch that has gone must fail rather than come back without its pull request.
				yield* branches.reset(input.branch, headSha).pipe(step("move the branch"));
				return { headSha, before };
			}).pipe(inRepo(repo));

		const awaitChecks: ScenarioHostShape["awaitChecks"] = (repo, headSha, deadline, worthWaiting) =>
			Effect.gen(function* () {
				const limitMs = D.toMillis(D.fromInputUnsafe(deadline));
				const start = yield* Clock.currentTimeMillis;
				let overallDoneAt: number | undefined;
				// Checks held up by the race, each with when it was seen completed, if it has been.
				const late = new Map<string, number | undefined>();
				while (true) {
					const runs = yield* readChecks(headSha);
					const newest = newestByName(runs);
					const answered = newest.get(OVERALL_CHECK)?.status === "completed";
					const now = yield* Clock.currentTimeMillis;
					if (answered) overallDoneAt ??= now;
					const expired = now - start >= limitMs;
					if (overallDoneAt === undefined) {
						// The deadline is for the bot's first answer.
						if (expired) return yield* new DeadlineExpired({ waitedSeconds: Math.round(limitMs / 1000) });
					} else {
						const waited = now - overallDoneAt;
						// The bot can put Savvy Web back to in progress too: record that, so the report shows it.
						if (!answered) late.set(OVERALL_CHECK, undefined);
						// A completed check can be put back to in progress, so a late check's time only stands while it stays done.
						for (const [name, at] of late) {
							late.set(name, newest.get(name)?.status === "completed" ? (at ?? waited) : undefined);
						}
						const open = [...newest.values()].filter((run) => run.status !== "completed");
						// The bot can complete Savvy Web a moment before its last operation check: wait a short window for the
						// rest, then longer while that can still pass the phase. Those windows bound the wait only while Savvy Web
						// stays completed; reopened, it is waited for until the deadline.
						const extend = answered && waited >= SETTLE_MS && waited < WINDOW_MS && worthWaiting(runs);
						const over = answered ? open.length === 0 || (waited >= SETTLE_MS && !extend) : expired;
						if (over) {
							return {
								runs,
								late: [...late].map(([name, at]) => ({
									name,
									seconds: Math.round((at ?? waited) / 1000),
									completed: at !== undefined,
									cutShort: at === undefined && waited < WINDOW_MS,
								})),
							};
						}
						if (extend) {
							for (const run of open) if (!late.has(run.name)) late.set(run.name, undefined);
						}
					}
					yield* Effect.sleep(interval);
				}
			}).pipe(inRepo(repo));

		const closeRun: ScenarioHostShape["closeRun"] = (repo, prNumber, branch) =>
			Effect.gen(function* () {
				const closed = yield* Effect.result(pulls.update(prNumber, { state: "closed" }));
				const deleted = yield* Effect.result(branches.delete(branch));
				const errors = [
					closed._tag === "Failure" ? `close #${prNumber}: ${closed.failure.message}` : undefined,
					deleted._tag === "Failure" ? `delete ${branch}: ${deleted.failure.message}` : undefined,
				].filter((e): e is string => e !== undefined);
				const outcome = { prClosed: closed._tag === "Success", branchDeleted: deleted._tag === "Success" };
				return errors.length === 0 ? outcome : { ...outcome, error: errors.join("; ") };
			}).pipe(inRepo(repo));

		/** The names under `.changeset/` at `ref`: the kit's content service reads files only, so this is the raw route. */
		const changesetNames = (repo: TestRepository, ref: string) =>
			client
				.request("GET /repos/{owner}/{repo}/contents/{path}", {
					owner: repo.owner,
					repo: repo.name,
					path: ".changeset",
					ref,
				})
				.pipe(
					Effect.map((entries) => (Array.isArray(entries) ? entries.map((entry) => entry.name) : [])),
					Effect.catchIf(GitHubError.hasKind("notFound"), () => Effect.succeed<Array<string>>([])),
					step("list main's changesets"),
				);

		const commitToMain: ScenarioHostShape["commitToMain"] = (repo, input) =>
			Effect.gen(function* () {
				const refused = (reason: string) => new HostError({ step: "commit to main", reason });
				if (!repo.mainWrites) return yield* refused(`${repo.fullName} is not marked for commits to main`);
				const outside = input.add.find((file) => !SCENARIO_CHANGESET.test(file.path));
				if (outside !== undefined) return yield* refused(`${outside.path} is not a .changeset/scenario-*.md file`);
				const mainSha = yield* branches.sha("main").pipe(step("read main"));
				const added = new Set(input.add.map((file) => file.path));
				const removed = input.removeScenarioChangesets
					? (yield* changesetNames(repo, mainSha))
							.map((name) => `.changeset/${name}`)
							.filter((path) => SCENARIO_CHANGESET.test(path) && !added.has(path))
					: [];
				if (input.add.length === 0 && removed.length === 0) return { headSha: mainSha, changed: false };
				const main = yield* commits.get(mainSha).pipe(step("read main's commit"));
				const tree = yield* commits
					.createTree({
						baseTree: main.treeSha,
						changes: [
							...input.add.map((file) => new FileContent({ path: file.path, content: file.content, mode: file.mode })),
							...removed.map((path) => new FileDeletion({ path })),
						],
					})
					.pipe(step("build the tree"));
				const headSha = yield* commits
					.createCommit({ message: withSignoff(input.message, true), tree, parents: [mainSha] })
					.pipe(step("create the commit"));
				// The kit's branch service only forces a move; this one must fail when main is no longer the parent.
				yield* client
					.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
						owner: repo.owner,
						repo: repo.name,
						ref: "heads/main",
						sha: headSha,
						force: false,
					})
					// Abandoned in flight, GitHub could still apply the move after cleanup had read main.
					.pipe(Effect.uninterruptible, step("move main"));
				return { headSha, changed: true };
			}).pipe(inRepo(repo));

		const openReleases = pulls
			.list({ head: RELEASE_BRANCH, base: "main", state: "open" })
			.pipe(Effect.retry(READ_RETRY), step("list the release pull requests"));

		const findRelease: ScenarioHostShape["findRelease"] = (repo) =>
			openReleases.pipe(
				Effect.map(([open]) => open?.number),
				inRepo(repo),
			);

		/** Fails when any of `names` on `sha` completed with a conclusion that `refuses`, naming every such check. */
		const refuseBotAnswer = (
			stepName: string,
			sha: string,
			names: ReadonlyArray<string>,
			refuses: (conclusion: string) => boolean,
		) =>
			Effect.gen(function* () {
				const newest = newestByName(yield* readChecks(sha));
				const refused = names.flatMap((name) => {
					const run = newest.get(name);
					return run?.status === "completed" && refuses(observedOf(run)) ? [run] : [];
				});
				if (refused.length === 0) return;
				const said = refused.map((run) => {
					const title = run.output?.title;
					const quoted = title === undefined || title === null ? "" : ` (${JSON.stringify(title)})`;
					return `${run.name} concluded ${observedOf(run)}${quoted}`;
				});
				const landed = refused.some((run) => run.output?.title === SUPERSEDED_TITLE)
					? ": another commit landed on main"
					: "";
				const reason = `the bot's ${said.join(", ")} on ${sha.slice(0, 7)}${landed}`;
				return yield* new HostError({ step: stepName, reason });
			});

		const readRelease = (repo: TestRepository, mainSha: string) =>
			Effect.gen(function* () {
				const [open] = yield* openReleases;
				if (open === undefined) return undefined;
				// Read raw: the kit's commit services do not say whether GitHub verified a commit's signature.
				const head = yield* client
					.request("GET /repos/{owner}/{repo}/commits/{ref}", {
						owner: repo.owner,
						repo: repo.name,
						ref: open.headSha,
					})
					.pipe(Effect.retry(READ_RETRY), step("read the release commit"));
				const parents = head.parents.map((parent) => parent.sha);
				if (parents.length !== 1 || parents[0] !== mainSha) return undefined;
				const versionAt = (ref: string) =>
					contents.getFile("package.json", { ref }).pipe(
						Effect.retry(READ_RETRY),
						Effect.flatMap(decodeVersion),
						Effect.map((manifest) => manifest.version),
						step(`read package.json at ${ref.slice(0, 7)}`),
					);
				// The commit's own files, since the pull request's list can lag the branch: its only parent is main, so they
				// are the same diff. A full page may be a cut list, which must not be judged.
				const files = head.files ?? [];
				if (files.length >= COMMIT_FILES_PAGE) {
					const reason = `the release commit changes ${COMMIT_FILES_PAGE} files or more, more than one answer lists`;
					return yield* new HostError({ step: "read the release commit", reason });
				}
				return {
					number: open.number,
					title: open.title,
					headSha: open.headSha,
					parents,
					verified: head.commit.verification?.verified === true,
					authorLogin: head.author?.login ?? "",
					version: yield* versionAt(open.headSha),
					mainVersion: yield* versionAt(mainSha),
					files: files.map((file) => ({ path: file.filename, status: file.status ?? "" })),
				};
			});

		const awaitRelease: ScenarioHostShape["awaitRelease"] = (repo, input) =>
			Effect.gen(function* () {
				const limitMs = D.toMillis(D.fromInputUnsafe(input.deadline));
				const start = yield* Clock.currentTimeMillis;
				while (true) {
					const read = yield* readRelease(repo, input.mainSha);
					if (read !== undefined) return read;
					yield* refuseBotAnswer(
						"await the release pull request",
						input.mainSha,
						[OVERALL_CHECK, RELEASE_CHECK],
						(conclusion) => conclusion !== "success",
					);
					if ((yield* Clock.currentTimeMillis) - start >= limitMs) {
						return yield* new DeadlineExpired({ waitedSeconds: Math.round(limitMs / 1000) });
					}
					yield* Effect.sleep(interval);
				}
			}).pipe(inRepo(repo));

		const awaitNoRelease: ScenarioHostShape["awaitNoRelease"] = (repo, input) =>
			Effect.gen(function* () {
				const limitMs = D.toMillis(D.fromInputUnsafe(input.deadline));
				const start = yield* Clock.currentTimeMillis;
				while (true) {
					const pull = yield* pulls
						.get(input.number)
						.pipe(Effect.retry(READ_RETRY), step("read the release pull request"));
					const closed = pull.state === "closed";
					const branchGone =
						closed &&
						!(yield* branches.exists(RELEASE_BRANCH).pipe(Effect.retry(READ_RETRY), step("read the release branch")));
					const read = { state: pull.state, merged: pull.merged, branchGone };
					const expired = (yield* Clock.currentTimeMillis) - start >= limitMs;
					if (pull.merged || branchGone || (closed && expired)) return read;
					if (!closed && input.mainSha !== undefined) {
						yield* refuseBotAnswer(
							"await the release pull request's close",
							input.mainSha,
							[OVERALL_CHECK],
							(conclusion) => conclusion === "cancelled",
						);
					}
					if (expired) return yield* new DeadlineExpired({ waitedSeconds: Math.round(limitMs / 1000) });
					yield* Effect.sleep(interval);
				}
			}).pipe(inRepo(repo));

		return ScenarioHost.of({
			openRun,
			pushAgain,
			awaitChecks,
			closeRun,
			commitToMain,
			findRelease,
			awaitRelease,
			awaitNoRelease,
		});
	});

/** Opens, watches and closes scenario runs on GitHub. */
export class ScenarioHost extends Context.Service<ScenarioHost, ScenarioHostShape>()("@integration/silk/ScenarioHost") {
	/** The host over kit services the caller provides. */
	static readonly layer = (
		options: ScenarioHostOptions,
	): Layer.Layer<ScenarioHost, never, GitBranch | GitCommit | PullRequest | CheckRun | GitHubClient | GitHubContent> =>
		Layer.effect(ScenarioHost, make(options));

	/**
	 * The live host: an installation token for the runner App's savvy-web installation, the kit services over it, and
	 * the sign-off of the runner App's bot user. Reads `SILK_RUNNER_APP_ID`, `SILK_RUNNER_PRIVATE_KEY` and
	 * `SILK_BOT_APP_ID`.
	 */
	static readonly layerLive = Layer.unwrap(
		Effect.gen(function* () {
			const appId = yield* Config.String("SILK_RUNNER_APP_ID");
			const privateKey = yield* Config.Redacted("SILK_RUNNER_PRIVATE_KEY");
			const botAppId = yield* Config.Int("SILK_BOT_APP_ID");
			const app = yield* GitHubApp;
			const token = yield* app.token({ appId, privateKey, owner: "savvy-web" });
			const identity = yield* app.identity({ appId, privateKey, installationToken: token.token });
			const kit = Layer.mergeAll(
				GitBranch.layer,
				GitCommit.layer,
				PullRequest.layer,
				CheckRun.layer,
				GitHubContent.layer,
			).pipe(Layer.provideMerge(GitHubClient.layerFromToken({ token: token.token })));
			return ScenarioHost.layer({ botAppId, signoff: identity.botIdentity().signoff, pollInterval: "15 seconds" }).pipe(
				Layer.provide(kit),
			);
		}),
	).pipe(
		Layer.provide(GitHubApp.layer),
		Layer.provide(Layer.merge(NodeHttpClient.layerUndici, NodeCrypto.layerSignature)),
	);
}
