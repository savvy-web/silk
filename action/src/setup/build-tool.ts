/**
 * Setting up a tool the plan builds with its own commands: find the tree on the runner, else restore or build it,
 * check it, and answer the `PATH` directories and variables its operations get.
 *
 * @remarks
 * The plan carries the instructions (`build`, `check`, `path`, `env`) and the action knows no tool by name. One tool is
 * one tree, its **prefix**: the kit's tool-cache entry `<RUNNER_TOOL_CACHE>/silk-build-<name>/<version>/<arch>`, made
 * and kept by the kit's `ToolInstaller.provisionBuild` in the form that names no file: the kit's integrity record
 * (`.effected-integrity.json`, written last, inside the tree) is what marks a tree complete, and the plan's `check` is
 * the proof that it works. The path is the same on every run of a runner image, so a tree that is compiled against it
 * still works where it is found. The whole sequence for one tool, in this order:
 *
 * 1. **A tree already on the runner comes first.** An entry that holds a record is the kit's hit, and the call's
 *    `verify` runs the plan's `check` on it: a pass uses it as it is and builds nothing (`origin: "runner"`). A failed
 *    check is one warning and our own typed error, so the kit removes the entry and builds once (step 2 onward), and a
 *    build that then fails leaves nothing there: the kit never puts back an entry `verify` refused. An entry with no
 *    record (a build that failed, was cancelled or was killed on a runner whose tool cache persists) is never checked
 *    and never used: the kit moves it aside, builds at the path and deletes it, so no file of it survives into the new
 *    tree. A `check` that could not even be started on a found tree (no scratch directory, no `bash`) is not a failed
 *    check: `verify` fails with the kit's `VerifyInconclusive`, the kit keeps the entry, and setup fails with
 *    `Checking <name> <version> failed: its check command could not be run.`
 * 2. **Then the cache, when the plan has a `cache`**, inside the kit's `build`, which hands the empty prefix
 *    (`setup/build-cache.ts` holds the key and the reasoning). A tree on the runner never touches it (`cache: "off"`),
 *    and a plan with `restore: false` restores nothing (`cache: "off"`) and still saves what it builds.
 *    A restored tree loses the record it was saved with at once, so a process killed before the kit writes its own
 *    leaves an entry that is not a hit. It is checked: a pass uses it (`origin: "cache"`, `cache: "hit"`) and it is not
 *    saved again. A restored tree whose `check` fails, or one that is not a directory, is one warning, and the prefix is
 *    emptied and the tool built (`origin: "build"`, `cache: "hit"`). A `check` that could not even be started on a
 *    restored tree is the same fixed failure as on a tree found on the runner, and the kit removes what it leaves. After
 *    a restore that is not a usable hit (a miss, a problem or timeout, a tree that failed its check) the prefix is
 *    emptied before the build, because a restore cut off part-way may have left files in it. A restore that fails or
 *    times out is one warning and reads as a miss (`cache: "miss"`); it never fails setup.
 * 3. **Otherwise the tree is built** (`origin: "build"`): `build` runs in the empty prefix, then `check`. A `build` that
 *    exits non-zero, is ended by a signal, runs past `timeoutSeconds` or cannot be started fails setup; so does a
 *    `check` that fails after a fresh build. Then and on an interruption the kit removes the prefix and writes no record.
 * 4. **A tree built in this run is saved**, once the kit has recorded it and before `installBuild` answers, under the
 *    key the restore made (so one that replaced a restored tree is newer than it). A plan with no `write` namespace has
 *    no key and saves nothing; a save that fails or times out is one warning and setup succeeds. Only a tree built in
 *    this run is saved: a failed build, a failed check and an interruption save nothing. The save is in `main` and adds
 *    nothing to the state `post` reads.
 *
 * **What the children get.** `build` and `check` are the plan's commands, run exactly as an operation's command is
 * (`bash --noprofile --norc -eo pipefail -c <command>`), through `isolatedChild` over the action's own environment (its
 * inputs, state and credentials removed, throwaway runner files, so what they write to `GITHUB_PATH`, `GITHUB_ENV` or
 * `GITHUB_OUTPUT` goes to files nobody reads), plus the tool's own `path` directories in front of `PATH`, the tool's `env`
 * and `SILK_TOOL_PREFIX`. They do not get what the rest of setup installed (no runtime, package manager or other tool
 * on `PATH`, none of the store or BATS variables) and they do not run in the workspace: each runs in an empty scratch
 * directory under the runner's temp directory that is gone when it ends. That is hygiene and reproducibility, not a
 * boundary: the commands are the plan's and are trusted, they share the runner's user, its file system and its network,
 * and nothing is filtered or sandboxed. A `check` names its binary by `SILK_TOOL_PREFIX`, because the runner image's own
 * `PATH` may hold another copy of it. Their output is inherited and the action reads none of it.
 *
 * **Why the name cannot meet another entry.** The tool cache is shared. `download.ts` caches under `silk-tool-<name>`
 * and this module under `silk-build-<name>`, and no runtime, package manager, Biome or BATS entry has either prefix.
 *
 * **Two limits, stated as facts.** (a) Two jobs that share one persisted tool cache and build the same name, version and
 * architecture at once are not supported (the kit's own limit). A hosted runner's tool cache is the job's own. (b) A
 * tree found on the runner is found by name, version and architecture alone, so a plan that changes `build` under the
 * same `version` uses the old tree on a runner whose tool cache persists: a changed `build` gets a new `version`. The
 * cache is not subject to (b): its key holds a digest of the tool's commands, `path` and `env`.
 *
 * **What a failure says.** Fixed text, the tool's name and version, and the exit code, the signal or the word
 * `timeoutSeconds`: never the commands' output and never a path the plan chose. A failure of the kit's own (the
 * prefix could not be made, moved or recorded) is `installerFailed`'s sentence with the kit's `show` line. The prefix is
 * the runner's own path and is printed in one `Info` line only.
 *
 * Imports from `src/setup/`, `src/contract/` and `operations/child-env.ts` only (a structure test enforces the
 * allowlist).
 *
 * @module setup/build-tool
 */

import type { ToolInstallerError } from "@effected/github-actions";
import { ToolInstaller, VerifyInconclusive } from "@effected/github-actions";
import { Duration, Effect, FileSystem, Option, Path, Ref, Result } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { PlanCache, SetupBuild } from "../contract/setup.js";
import { TOOL_PREFIX_VARIABLE } from "../contract/setup.js";
import { isolatedChild } from "../operations/child-env.js";
import type { BuildCacheOutcome } from "./build-cache.js";
import { BuildCache } from "./build-cache.js";
import type { CacheProblem } from "./dependency-cache.js";
import { RESTORE_DEADLINE, SAVE_DEADLINE } from "./dependency-cache.js";
import type { SetupError } from "./error.js";
import { toolsFailed as failed } from "./error.js";
import type { Host } from "./host.js";
import { installerFailed } from "./reason.js";

/** The tool name a built tool's entry has in the runner's tool cache: `silk-build-<name>`, a prefix no download, runtime or installer entry has. */
export const BUILD_TOOL_PREFIX = "silk-build-";

/** The runner files of a `build` or `check` go in this directory under `<temp>/silk/`, a name no operation id (`^[a-z0-9]`) can have. */
const RUNNER_FILES_DIRECTORY = "_build";

/** Where a tool's tree came from: already on the runner, restored from the cache, or built in this run. */
export type BuildOrigin = "runner" | "cache" | "build";

/** A tool the plan builds, once it is set up. */
export interface BuiltTool {
	readonly name: string;
	readonly version: string;
	/** Where the tree the commands got came from. */
	readonly origin: BuildOrigin;
	/** What the cache answered: an entry was restored, it was asked and gave nothing (or failed), or it was not asked. */
	readonly cache: BuildCacheOutcome;
	/** Directories to put in front of an operation's `PATH`, in the tool's own order. */
	readonly pathPrepends: ReadonlyArray<string>;
	/** Variables the operations receive. Never `SILK_TOOL_PREFIX`, which only the tool's own commands get. */
	readonly environment: Readonly<Record<string, string>>;
}

/** Where and for whom a tool is built. */
export interface BuildContext {
	/** The runner's machine; its architecture is in the prefix. */
	readonly host: Host;
	/** The action's whole environment, read once by the caller from `ActionEnvironment`'s `all`. */
	readonly environment: Readonly<Record<string, string>>;
	/** The runner's temp directory: each child's scratch directory and throwaway runner files are made under `silk/` in it. */
	readonly tempDirectory: string;
	/** The time a stopped child has to exit on `SIGTERM` before it is killed (a test passes a short one). */
	readonly killGrace?: Duration.Input;
	/** The plan's `cache`, when it has one: the namespaces the tree is restored from before it is built and saved under after. Left out, the cache is never asked. */
	readonly cache?: PlanCache;
}

/**
 * The runner's tool cache, which a plan with a `build` tool needs: `RUNNER_TOOL_CACHE`, without a trailing slash.
 *
 * @remarks
 * `RUNNER_TOOL_CACHE` unset, empty or not an absolute path is a failure with a fixed message that does not repeat the
 * value, so a plan with a `build` tool fails before anything is downloaded on a runner whose tool cache cannot be
 * placed. Only the hosts the action supports (Linux and macOS) exist, so an absolute path starts with `/`. The kit's
 * installer reads the same variable for the entry's path.
 */
export const buildRoot = (environment: Readonly<Record<string, string>>): Result.Result<string, SetupError> => {
	const cache = environment.RUNNER_TOOL_CACHE;
	return cache === undefined || !cache.startsWith("/")
		? Result.fail(
				failed(
					"Cannot build the plan's tools: RUNNER_TOOL_CACHE is not set to an absolute path, so there is nowhere to build them.",
				),
			)
		: Result.succeed(cache.replace(/\/+$/u, ""));
};

/** The tool-cache name of a built tool: `silk-build-<name>`. */
export const buildToolName = (tool: Pick<SetupBuild, "name">): string => `${BUILD_TOOL_PREFIX}${tool.name}`;

/**
 * The directories and variables a tool's operations get: each `path` entry and each `{ path }` value joined under the
 * prefix, each `{ value }` as it is.
 *
 * @remarks
 * The contract keeps a relative path inside the prefix (no `..`, no absolute path), so a join cannot leave it.
 * `SILK_TOOL_PREFIX` is not here: only the tool's own `build` and `check` get it.
 */
export const buildEnvironment = (
	tool: Pick<SetupBuild, "path" | "env">,
	prefix: string,
): { readonly pathPrepends: ReadonlyArray<string>; readonly environment: Readonly<Record<string, string>> } => ({
	pathPrepends: (tool.path ?? []).map((entry) => `${prefix}/${entry}`),
	environment: Object.fromEntries(
		Object.entries(tool.env ?? {}).map(([name, value]) => [
			name,
			"path" in value ? `${prefix}/${value.path}` : value.value,
		]),
	),
});

/** How a child ended, before it is ruled on. */
type Ended =
	| { readonly _tag: "Exited"; readonly code: number }
	| { readonly _tag: "Signaled"; readonly signal: string }
	| { readonly _tag: "TimedOut" }
	| { readonly _tag: "CouldNotRun" };

/**
 * The words a child's ending is told in: an exit code, the operating system's own name for a signal, the plan's own
 * `timeoutSeconds`, or that it could not be started. Never anything the child printed.
 */
const describeEnding = (ended: Ended, timeoutSeconds: number | undefined): string => {
	switch (ended._tag) {
		case "Exited":
			return `exited with exit code ${ended.code}`;
		case "Signaled":
			return `was ended by the signal ${ended.signal}`;
		case "TimedOut":
			return `did not finish within its timeoutSeconds of ${timeoutSeconds}`;
		case "CouldNotRun":
			return "could not be run";
	}
};

/** The two commands a tool carries. */
type Command = "build" | "check";

/** Whether a child's ending is a pass: it exited with code 0. */
const passed = (ended: Ended): ended is { readonly _tag: "Exited"; readonly code: 0 } =>
	ended._tag === "Exited" && ended.code === 0;

/** The `Info` line that says which way a tool went. The prefix is the runner's own path. */
const logWay = (tool: SetupBuild, way: string, prefix: string) =>
	Effect.logInfo(`Build tool ${tool.name} ${tool.version}: ${way} (${prefix})`);

/** The reason of a cache problem and its status, as one parenthesis: `(refused with status 403)`. */
const reasonOf = (problem: CacheProblem): string =>
	`(${problem.reason}${problem.status === undefined ? "" : ` with status ${problem.status}`})`;

/** What the log says of a restore that had no problem. */
const RESTORED: Readonly<Record<BuildCacheOutcome, string>> = {
	hit: "restored its tree from the cache",
	miss: "nothing in the cache to restore",
	off: "the plan says not to restore",
};

/**
 * The one warning for a restore that went wrong, or for a key that could not be made. Closed words only: the tool's
 * name and version (the `label`), the reason and its status, and nothing the backend said, nothing of the image and
 * nothing of the key or its length. A switch with no default, so a reason added to the problem fails to compile here.
 */
const restoreProblem = (label: string, problem: CacheProblem): string => {
	switch (problem.reason) {
		case "timedOut":
			return `Build tool ${label}: restoring its tree from the cache timed out after ${Duration.toMinutes(RESTORE_DEADLINE)} minutes and was abandoned. It is built instead.`;
		case "misconfigured":
			return `Build tool ${label}: could not restore its tree from the cache ${reasonOf(problem)}. The Actions cache is only reachable from a \`uses:\` step, never from \`run:\`. It is built instead.`;
		case "keyTooLong":
			return `Build tool ${label}: could not make its cache key (${problem.reason}), so the cache is not used for it. It is built instead.`;
		case "lockfile":
		case "invalidKey":
		case "unreachable":
		case "refused":
		case "archiveFailed":
		case "transferFailed":
			return `Build tool ${label}: could not restore its tree from the cache ${reasonOf(problem)}. It is built instead.`;
		default:
			return problem.reason satisfies never;
	}
};

/** The one warning for a save that went wrong: a switch with no default, as {@link restoreProblem} is. */
const saveProblem = (label: string, problem: CacheProblem): string => {
	switch (problem.reason) {
		case "timedOut":
			return `Build tool ${label}: saving its tree to the cache timed out after ${Duration.toMinutes(SAVE_DEADLINE)} minutes and was abandoned. The next run builds it again.`;
		case "keyTooLong":
		case "lockfile":
		case "misconfigured":
		case "invalidKey":
		case "unreachable":
		case "refused":
		case "archiveFailed":
		case "transferFailed":
			return `Build tool ${label}: could not save its tree to the cache ${reasonOf(problem)}. The next run builds it again.`;
		default:
			return problem.reason satisfies never;
	}
};

/** Where a tree came from and what the cache said, as `build` learns it inside the kit's call. */
interface Way {
	readonly origin: BuildOrigin;
	readonly cache: BuildCacheOutcome;
	readonly key: Option.Option<string>;
}

/**
 * Sets up a tool the plan builds: the kit's `ToolInstaller.provisionBuild` finds it on the runner (our `check` as its
 * `verify`), or our `build` restores it from the cache or builds it and checks it; then a tree built in this run is
 * saved, and the answer says where its directories and variables are.
 *
 * @remarks
 * Fails with a `SetupError` for the `tools` component; see the module doc for what its message may carry, and for what
 * a failure leaves on disk. Interruption is not a failure: it ends the running child (its process group, `SIGTERM` and
 * then `SIGKILL` after the grace), and the kit removes the prefix and records nothing. The cache is neither a failure
 * nor a requirement of the plan: `BuildCache` never fails, and is asked only when the context carries the plan's
 * `cache`.
 */
export const installBuild = (
	tool: SetupBuild,
	context: BuildContext,
): Effect.Effect<
	BuiltTool,
	SetupError,
	BuildCache | ToolInstaller | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const service = yield* BuildCache;
		const installer = yield* ToolInstaller;
		const label = `${tool.name} ${tool.version}`;
		const silk = path.join(context.tempDirectory, "silk");
		const way = yield* Ref.make<Way>({ origin: "build", cache: "off", key: Option.none() });

		/** Runs one of the tool's commands in an empty scratch directory of its own, and answers how it ended. */
		const run = (which: Command, prefix: string): Effect.Effect<Ended> => {
			const own = buildEnvironment(tool, prefix);
			return Effect.scoped(
				Effect.gen(function* () {
					yield* fs.makeDirectory(silk, { recursive: true });
					// The kit's scratch directory: empty, beside the throwaway runner files, and gone with them when this
					// scope closes, after the child's own release.
					const { options } = yield* isolatedChild(path.join(silk, RUNNER_FILES_DIRECTORY), {
						base: context.environment,
						platform: context.host.platform,
						extra: { ...own.environment, [TOOL_PREFIX_VARIABLE]: prefix },
						pathPrepends: own.pathPrepends,
						scratchCwd: true,
						...(context.killGrace === undefined ? {} : { killGrace: context.killGrace }),
					});
					yield* Effect.logInfo(`Build tool ${label}: running its ${which} command`);
					const handle = yield* spawner.spawn(
						ChildProcess.make("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", tool[which]], options),
					);
					const status = yield* tool.timeoutSeconds === undefined
						? Effect.map(handle.exitStatus, Option.some)
						: Effect.timeoutOption(handle.exitStatus, Duration.seconds(tool.timeoutSeconds));
					if (Option.isNone(status)) {
						// Closing the scope ends the process group, escalating after the grace.
						return { _tag: "TimedOut" } as const;
					}
					return status.value._tag === "Signaled"
						? ({ _tag: "Signaled", signal: status.value.signal } as const)
						: ({ _tag: "Exited", code: status.value.code } as const);
				}),
			).pipe(
				// Only what the platform raised: a spawn that failed, or a directory or file that could not be made.
				// Interruption is not an error here and passes through.
				Effect.catch((error) =>
					Effect.as(Effect.logDebug(`The ${which} of ${label} could not be run: ${String(error)}`), {
						_tag: "CouldNotRun",
					} as const),
				),
				Effect.provideService(FileSystem.FileSystem, fs),
				Effect.provideService(Path.Path, path),
			);
		};

		/** The failure of a check that could not even be started, which says nothing about the tree it was to check. */
		const couldNotCheck = (ended: Ended) =>
			failed(`Checking ${label} failed: its check command ${describeEnding(ended, tool.timeoutSeconds)}.`);

		/** Empties the prefix the kit handed over: whatever a restore or an earlier tree left is never built over. */
		const emptied = (prefix: string) =>
			Effect.gen(function* () {
				yield* fs.remove(prefix, { recursive: true, force: true });
				yield* fs.makeDirectory(prefix, { recursive: true });
			}).pipe(Effect.mapError(() => failed(`Cannot build ${label}: an earlier tree of it could not be removed.`)));

		/**
		 * The kit's `verify`: the plan's `check` on a tree the kit found on the runner. A tree built or restored in this
		 * call was checked inside `build` already, so a fresh answer passes here.
		 */
		const verify = (entry: { readonly directory: string; readonly hit: boolean }) =>
			Effect.gen(function* () {
				if (!entry.hit) return;
				const checked = yield* run("check", entry.directory);
				if (passed(checked)) return;
				// A check that could not even be started (no scratch directory, no bash) says nothing about the tree: the
				// kit keeps it, and setup fails with that.
				if (checked._tag === "CouldNotRun") {
					return yield* Effect.fail(new VerifyInconclusive({ cause: couldNotCheck(checked) }));
				}
				yield* Effect.logWarning(
					`Build tool ${label}: the tree on the runner failed its check (its check command ${describeEnding(checked, tool.timeoutSeconds)}), so it is deleted and built again.`,
				);
				return yield* Effect.fail(
					failed(`Checking ${label} failed: its check command ${describeEnding(checked, tool.timeoutSeconds)}.`),
				);
			});

		/** Builds the tree in the prefix and checks it. Any failure leaves the kit to remove the prefix. */
		const buildHere = (prefix: string) =>
			Effect.gen(function* () {
				const built = yield* run("build", prefix);
				if (!passed(built)) {
					return yield* Effect.fail(
						failed(`Building ${label} failed: its build command ${describeEnding(built, tool.timeoutSeconds)}.`),
					);
				}
				const checked = yield* run("check", prefix);
				if (!passed(checked)) {
					return yield* Effect.fail(
						failed(
							`Checking ${label} failed: its check command ${describeEnding(checked, tool.timeoutSeconds)} after it was built.`,
						),
					);
				}
			});

		/**
		 * The kit's `build`, handed the empty prefix: the cache first when the plan has one, then a build. A restored tree
		 * that passes its check is the answer, and is not saved again.
		 */
		const build = (prefix: string) =>
			Effect.gen(function* () {
				yield* Ref.set(way, { origin: "build", cache: "off", key: Option.none<string>() } satisfies Way);
				if (context.cache !== undefined) {
					const restored = yield* service.restore({
						cache: context.cache,
						tool,
						host: context.host,
						environment: context.environment,
						prefix,
					});
					yield* Ref.set(way, { origin: "build", cache: restored.outcome, key: restored.key } satisfies Way);
					yield* Option.match(restored.problem, {
						onNone: () => Effect.logInfo(`Build tool ${label}: ${RESTORED[restored.outcome]}`),
						onSome: (problem) => Effect.logWarning(restoreProblem(label, problem)),
					});
					if (restored.outcome === "hit") {
						// The record the tree was saved with is the kit's word that it is complete, which only the kit may
						// write for this run: without it, a process killed before the kit writes its own leaves no hit.
						yield* fs.remove(path.join(prefix, ToolInstaller.integrityRecordName), { force: true }).pipe(Effect.ignore);
						// Only a real directory is a tree: a link or a file at the prefix is what a broken entry would leave.
						const isTree = yield* fs.lstat(prefix).pipe(
							Effect.map((info) => info.type === "Directory"),
							Effect.orElseSucceed(() => false),
						);
						if (!isTree) {
							yield* Effect.logWarning(
								`Build tool ${label}: the cache entry did not hold the tool's directory, so it is deleted and built again.`,
							);
						} else {
							const checked = yield* run("check", prefix);
							if (passed(checked)) {
								yield* Ref.update(way, (current): Way => ({ ...current, origin: "cache" }));
								return;
							}
							// As for a tree on the runner: a check that could not be run says nothing about the tree. The kit
							// removes what it leaves.
							if (checked._tag === "CouldNotRun") return yield* Effect.fail(couldNotCheck(checked));
							yield* Effect.logWarning(
								`Build tool ${label}: the tree restored from the cache failed its check (its check command ${describeEnding(checked, tool.timeoutSeconds)}), so it is deleted and built again.`,
							);
						}
					}
					// Whatever a restore left (an extraction cut off part-way, or a tree that failed its check) is never built over.
					yield* emptied(prefix);
				}
				yield* buildHere(prefix);
			});

		const answer = yield* installer
			.provisionBuild({ tool: buildToolName(tool), version: tool.version, build, verify })
			.pipe(
				Effect.catchTag("VerifyInconclusive", (inconclusive) => Effect.fail(inconclusive.cause)),
				Effect.catchTag("ToolInstallerError", (error: ToolInstallerError) =>
					Effect.fail(failed(installerFailed(tool.name, tool.version, context.host, error))),
				),
			);
		const prefix = answer.directory;
		const own = buildEnvironment(tool, prefix);
		if (answer.hit) {
			yield* logWay(tool, "found on the runner and its check passed, so it is used as it is", prefix);
			return { name: tool.name, version: tool.version, origin: "runner", cache: "off", ...own };
		}
		const { origin, cache, key } = yield* Ref.get(way);
		if (origin === "cache") {
			yield* logWay(tool, "restored from the cache and its check passed, so it is used as it is", prefix);
			return { name: tool.name, version: tool.version, origin, cache, ...own };
		}
		yield* logWay(tool, "built in this run and its check passed", prefix);

		// 4. A tree built in this run is saved as soon as the kit has recorded it, under the key the restore made. A save
		// that fails is one warning: the tree is there and the run goes on. A plan with no `write` has no key.
		if (Option.isSome(key)) {
			const saved = yield* service.save(prefix, key.value);
			yield* typeof saved === "string"
				? Effect.logInfo(
						saved === "written"
							? `Build tool ${label}: saved its tree to the cache under ${key.value}`
							: `Build tool ${label}: an entry already exists under ${key.value}, so nothing was saved`,
					)
				: Effect.logWarning(saveProblem(label, saved));
		}
		return { name: tool.name, version: tool.version, origin, cache, ...own };
	});
