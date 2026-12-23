/**
 * Collects the changes document: everything that differs in the working tree from the checked-out commit.
 *
 * @remarks
 * A bot writes a commit from this document, so a path or a byte that is wrong ends up in a commit. Whatever this
 * module cannot say exactly it refuses, naming the path, and nothing is ever replaced or repaired.
 *
 * **The commands' index is not read.** A command can stage, `git add -N`, or mark a changed file skip-worktree or
 * assume-unchanged, so the comparison runs on a private index of its own (`GIT_INDEX_FILE` in the runner's temp
 * directory), read from the commit: `read-tree`, `update-index --refresh`, `diff-files`, and `ls-files --others` for
 * what the commit does not hold. One thing comes from `HEAD`: a path a command committed that an ignore rule matches
 * is tracked, not ignored, so what `HEAD` adds over the commit is listed too.
 *
 * The configuration that decides what counts as a change is pinned (`GIT_CONFIG`), so a command's `git config` cannot
 * hide one, hooks do not run and replace refs are ignored. The repository's attributes and filters still apply to
 * that comparison, as they would to a commit, and a changed file whose bytes a commit would not hold as they are on
 * disk is refused.
 *
 * Git is spawned here and not through `@effected/git`: its `Git.raw` answers text, which would replace the bytes of a
 * path that is not UTF-8, and it has no member that compares the working tree through a private index. git gets the
 * environment a plan's command does, without the action's inputs, state, credentials and the runner's command files,
 * and without the variables that point git at another repository.
 *
 * Git does not list an empty directory, a FIFO or a socket, so an untracked one is not in the document. A file in the
 * commit is listed however it changed. A modified executable file keeps its mode: the document carries none.
 *
 * @module artifacts/changes
 */

import { ChildEnv } from "@effected/github-actions";
import { Data, Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ChangedFile } from "../contract/changes.js";
import { ChangesDocument, MAX_CHANGED_PATHS, MAX_CHANGES_BYTES } from "../contract/changes.js";
import { ChangesIdentity } from "../contract/identity.js";
import type { RunResult } from "../contract/result.js";
import type { ArtifactRefusal } from "../format.js";
import { formatArtifactRefusal, formatGitFailed } from "../format.js";
import { platformOf } from "../operations/child-env.js";

/** One artifact as the run result names it. */
export type ArtifactResult = NonNullable<RunResult["artifacts"]>[number];

/**
 * Raised when an artifact cannot be made exactly or cannot be uploaded.
 *
 * @remarks
 * `message` is fixed text, a count, git's subcommand and exit code, the upload's closed reason and status, or a path
 * quoted onto one line. No `cause` is kept: an upload's failure can hold a signed address.
 */
export class ArtifactStepError extends Data.TaggedError("ArtifactStepError")<{
	readonly reason:
		| Exclude<ArtifactRefusal["reason"], "unreadable" | "scratch">
		| "git"
		| "read"
		| "write"
		| "runner"
		| "upload";
	readonly message: string;
	/** What had been uploaded before the failure. */
	readonly uploaded?: ReadonlyArray<ArtifactResult>;
}> {}

/** What the changes are collected from. */
export interface ChangesOptions {
	readonly workspace: string;
	/** The checked-out commit, forty hex characters. */
	readonly commit: string;
	/** The runner's temp directory, where the private index is made. */
	readonly tempDirectory: string;
	/** The action's whole environment; git is given it without the action's own variables. */
	readonly environment: Readonly<Record<string, string>>;
	/** `RUNNER_OS`. */
	readonly os: string;
}

/** What is pinned for every git call, over the repository's and the user's configuration. */
const GIT_CONFIG: ReadonlyArray<string> = [
	"core.autocrlf=false",
	"core.fileMode=true",
	"core.fsmonitor=false",
	"core.hooksPath=/dev/null",
	"core.ignoreCase=false",
	"core.safecrlf=false",
	"core.sparseCheckout=false",
	"core.splitIndex=false",
	"core.symlinks=true",
	"core.untrackedCache=false",
].flatMap((entry) => ["-c", entry]);

/** The variables that point git at a particular repository or index, withheld from the job's environment. */
const REPOSITORY_VARIABLES: ReadonlyArray<string> = [
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_CONFIG",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_PARAMETERS",
	"GIT_DIR",
	"GIT_GRAFT_FILE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_PREFIX",
	"GIT_REPLACE_REF_BASE",
	"GIT_SHALLOW_FILE",
	"GIT_WORK_TREE",
];

/** The files handed to one `git hash-object`, which keeps its argument list well under the system's limit. */
const HASH_BATCH = 100;

const SYMLINK_MODE = "120000";
const GITLINK_MODE = "160000";
const ABSENT_MODE = "000000";

/** A byte order mark is content, so it survives; anything that is not UTF-8 throws. */
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const decodeStrictly = (bytes: Uint8Array): string | undefined => {
	try {
		return strictDecoder.decode(bytes);
	} catch {
		return undefined;
	}
};

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The document's text: the artifact's file is exactly this. */
export const encodeChanges = (document: ChangesDocument): string => JSON.stringify(document);

type Refusal = ArtifactRefusal & {
	readonly reason: Exclude<ArtifactRefusal["reason"], "unreadable" | "scratch">;
};

const refuse = (refusal: Refusal) =>
	Effect.fail(new ArtifactStepError({ reason: refusal.reason, message: formatArtifactRefusal(refusal) }));

const unreadable = (path: string) => () =>
	new ArtifactStepError({ reason: "read", message: formatArtifactRefusal({ reason: "unreadable", path }) });

/** The NUL-terminated records of `bytes`. */
const records = (bytes: Uint8Array): ReadonlyArray<Uint8Array> => {
	const found: Array<Uint8Array> = [];
	let start = 0;
	for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
		found.push(bytes.subarray(start, end));
		start = end + 1;
	}
	return found;
};

/** A path git printed, or the refusal for one that is not UTF-8. */
const decodePath = (bytes: Uint8Array) => {
	const path = decodeStrictly(bytes);
	return path === undefined
		? refuse({ reason: "path-not-utf8", path: new TextDecoder().decode(bytes) })
		: Effect.succeed(path);
};

/**
 * Everything that differs from `options.commit` in the working tree, tracked or not, ignored files left out, a rename
 * as one deletion and one new file.
 */
export const collectChanges = (
	options: ChangesOptions,
): Effect.Effect<
	ChangesDocument,
	ArtifactStepError,
	ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const scratch = yield* fs
				.makeTempDirectoryScoped({ directory: options.tempDirectory, prefix: "silk-changes-" })
				.pipe(
					Effect.mapError(
						() => new ArtifactStepError({ reason: "write", message: formatArtifactRefusal({ reason: "scratch" }) }),
					),
				);
			const childEnvironment = ChildEnv.withhold(options.environment, {
				names: [...ChildEnv.actionAndStepPrivate.names, ...REPOSITORY_VARIABLES],
				prefixes: ChildEnv.actionAndStepPrivate.prefixes,
				platform: platformOf(options.os),
				set: { GIT_INDEX_FILE: path.join(scratch, "index"), GIT_NO_REPLACE_OBJECTS: "1" },
			});

			/**
			 * `git <args>` in the workspace, its stdout as bytes. `maxRecords` stops a listing as soon as it holds more
			 * NUL-terminated records than that, so an enormous one is not read whole.
			 */
			const git = (args: readonly [string, ...Array<string>], maxRecords = Number.POSITIVE_INFINITY) =>
				Effect.scoped(
					Effect.gen(function* () {
						const failed = (code?: number) =>
							new ArtifactStepError({ reason: "git", message: formatGitFailed(args[0], code) });
						const handle = yield* spawner
							.spawn(
								ChildProcess.make("git", [...GIT_CONFIG, ...args], {
									...childEnvironment,
									cwd: options.workspace,
									stdin: "ignore",
									stderr: "ignore",
									forceKillAfter: "5 seconds",
								}),
							)
							.pipe(Effect.mapError(() => failed()));
						const chunks: Array<Uint8Array> = [];
						let seen = 0;
						yield* handle.stdout.pipe(
							Stream.mapError(() => failed()),
							Stream.runForEach((chunk) => {
								chunks.push(chunk);
								seen += chunk.reduce((count, byte) => (byte === 0 ? count + 1 : count), 0);
								return seen > maxRecords ? refuse({ reason: "too-many-paths" }) : Effect.void;
							}),
						);
						const code = yield* handle.exitCode.pipe(Effect.mapError(() => failed()));
						if (code !== 0) return yield* Effect.fail(failed(code));
						return Buffer.concat(chunks);
					}),
				);

			/** The paths of a NUL-terminated listing. */
			const paths = (args: readonly [string, ...Array<string>], maxRecords?: number) =>
				git(args, maxRecords).pipe(Effect.flatMap((output) => Effect.forEach(records(output), decodePath)));

			const at = (relative: string): string => path.join(options.workspace, relative);

			/** Whether `relative` is there under exactly this spelling, reached through real directories only. */
			const presentExactly = (relative: string) =>
				Effect.gen(function* () {
					const segments = relative.split("/");
					let directory = options.workspace;
					for (const [index, segment] of segments.entries()) {
						const entries = yield* fs.readDirectory(directory).pipe(Effect.mapError(unreadable(relative)));
						if (!entries.includes(segment)) return false;
						directory = path.join(directory, segment);
						if (index < segments.length - 1) {
							const info = yield* fs.lstat(directory).pipe(Effect.mapError(unreadable(relative)));
							if (info.type !== "Directory") return false;
						}
					}
					return true;
				});

			/** Path to whether it was deleted: false means its content goes in the document. */
			const changes = new Map<string, boolean>();

			yield* git(["read-tree", options.commit]);
			yield* git(["update-index", "-q", "--refresh"]);

			// The commit's own paths that differ: `:<old mode> <new mode> <old id> <new id> <status>`, then the path.
			const diff = records(
				yield* git(["diff-files", "-z", "--no-renames", "--ignore-submodules=none"], 2 * MAX_CHANGED_PATHS + 1),
			);
			for (let index = 0; index + 1 < diff.length; index += 2) {
				const [before = "", after = ""] = new TextDecoder().decode(diff[index]).slice(1).split(" ");
				const changed = yield* decodePath(diff[index + 1] ?? new Uint8Array());
				if (before === GITLINK_MODE || after === GITLINK_MODE) {
					return yield* refuse({ reason: "submodule", path: changed });
				}
				if (after === ABSENT_MODE) {
					changes.set(changed, true);
					continue;
				}
				if (before === SYMLINK_MODE || after === SYMLINK_MODE) {
					return yield* refuse({ reason: "symlink", path: changed });
				}
				if (before !== after) {
					return yield* refuse({ reason: "mode", path: changed });
				}
				changes.set(changed, false);
			}

			// What the commit does not hold: what is untracked and not ignored, and what a command committed.
			const untracked = yield* paths(
				["ls-files", "-z", "--others", "--exclude-standard", "--full-name"],
				MAX_CHANGED_PATHS,
			);
			const committed = yield* paths(
				["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--diff-filter=A", options.commit, "HEAD"],
				MAX_CHANGED_PATHS,
			);
			const others = new Set(untracked);
			const added: Array<string> = [];
			for (const candidate of new Set([...untracked, ...committed])) {
				// git lists an untracked repository of its own as a directory, with a trailing slash.
				if (candidate.endsWith("/")) {
					return yield* refuse({ reason: "submodule", path: candidate.slice(0, -1) });
				}
				const listed = others.has(candidate);
				// A committed path that was removed again is not there to list.
				if (!listed && !(yield* presentExactly(candidate))) continue;
				const info = yield* fs.lstat(at(candidate)).pipe(Effect.mapError(unreadable(candidate)));
				if (info.type === "SymbolicLink") return yield* refuse({ reason: "symlink", path: candidate });
				// A committed file that is now a directory: what is in it is listed, or ignored.
				if (info.type === "Directory" && !listed) continue;
				if (info.type !== "File") return yield* refuse({ reason: "not-a-file", path: candidate });
				if ((info.mode & 0o100) !== 0) return yield* refuse({ reason: "executable", path: candidate });
				changes.set(candidate, false);
				added.push(candidate);
			}

			// On a case-insensitive file system git finds a file renamed by case alone under its old name, so a new path
			// that differs from a tracked one by case is checked against the names the directory really holds.
			if (added.length > 0) {
				const folded = new Set(added.map((name) => name.toLowerCase()));
				for (const tracked of yield* paths(["ls-files", "-z", "--full-name"])) {
					if (folded.has(tracked.toLowerCase()) && changes.get(tracked) !== true && !(yield* presentExactly(tracked))) {
						changes.set(tracked, true);
					}
				}
			}

			if (changes.size > MAX_CHANGED_PATHS) return yield* refuse({ reason: "too-many-paths" });
			// The default sort compares UTF-16 code units, which is the contract's order and not git's byte order.
			const sorted = [...changes.keys()].sort();
			const contents = sorted.filter((name) => changes.get(name) === false);

			// git reports a named pipe in a tracked file's place as a changed file, and reading one never ends, so every
			// file is checked before git or this module opens it. The content alone over the limit is refused from the sizes,
			// with nothing read.
			let size = 0;
			for (const name of contents) {
				const info = yield* fs.lstat(at(name)).pipe(Effect.mapError(unreadable(name)));
				if (info.type !== "File") return yield* refuse({ reason: "not-a-file", path: name });
				size += Number(info.size);
				if (size > MAX_CHANGES_BYTES) return yield* refuse({ reason: "too-large" });
			}

			// A commit holds what git's clean step makes of a file, and the document holds what is on disk.
			for (let start = 0; start < contents.length; start += HASH_BATCH) {
				const batch = contents.slice(start, start + HASH_BATCH);
				const raw = new TextDecoder().decode(yield* git(["hash-object", "--no-filters", "--", ...batch])).split("\n");
				const cleaned = new TextDecoder().decode(yield* git(["hash-object", "--", ...batch])).split("\n");
				const converted = batch.find((_, index) => raw[index] !== cleaned[index]);
				if (converted !== undefined) return yield* refuse({ reason: "converted", path: converted });
			}

			const empty = { $schema: ChangesIdentity.$id, commit: options.commit };
			let total = byteLength(encodeChanges(new ChangesDocument({ ...empty, files: [] })));
			const files: Array<ChangedFile> = [];
			for (const name of sorted) {
				let file: ChangedFile;
				if (changes.get(name) === true) {
					file = { path: name, deleted: true };
				} else {
					const content = decodeStrictly(yield* fs.readFile(at(name)).pipe(Effect.mapError(unreadable(name))));
					if (content === undefined) return yield* refuse({ reason: "not-utf8", path: name });
					file = { path: name, content };
				}
				total += byteLength(JSON.stringify(file)) + (files.length === 0 ? 0 : 1);
				if (total > MAX_CHANGES_BYTES) return yield* refuse({ reason: "too-large" });
				files.push(file);
			}
			return new ChangesDocument({ ...empty, files });
		}),
	);
