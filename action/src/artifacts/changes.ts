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
 * what the commit does not hold. Two things come from `HEAD`: a path a command committed that an ignore rule matches
 * is tracked, not ignored, so what `HEAD` adds over the commit is listed too, and a submodule pointer it changes is
 * refused.
 *
 * **Only the repository's `.gitignore` files ignore.** `--exclude-standard` would also read `.git/info/exclude` and
 * `core.excludesFile` (by default a file under `HOME`), which a command can write and the document never shows.
 * A command can still edit a `.gitignore`: that decides what is ignored, and the edit is in the document, unless the
 * `.gitignore` is new and ignores itself.
 *
 * The private index knows nothing of the checkout, so `diff-files` also lists an untouched file whose committed bytes
 * its attributes would no longer make. A file that holds exactly the committed blob is not a change.
 *
 * The configuration that decides what counts as a change is pinned (`GIT_CONFIG`) and the working tree is the
 * workspace whatever `core.worktree` says, hooks do not run and replace refs are ignored. The repository's attributes
 * and filters still apply to that comparison, as they would to a commit, so a command's own clean filter can hide its
 * change. A listed file whose bytes a commit would not hold as they are on disk is refused. That is decided by adding
 * it to the private index, which keeps CRLF where the committed file has it; the objects this writes go to a store in
 * the scratch directory and not into the repository.
 *
 * Git is spawned here and not through `@effected/git`: its `Git.raw` answers text, which would replace the bytes of a
 * path that is not UTF-8, and it has no member that compares the working tree through a private index. git gets the
 * environment a plan's command does, without the action's inputs, state, credentials and the runner's command files,
 * and without the variables that point git at another repository. The workspace is named safe, so a checkout that
 * another user owns (a job in a container) is still read.
 *
 * Git does not list an empty directory, a FIFO or a socket, so an untracked one is not in the document. A file in the
 * commit is listed however it changed. A modified executable file keeps its mode: the document carries none.
 *
 * @module artifacts/changes
 */

import { ChildEnv } from "@effected/github-actions";
import type { ChangedFile, PackageOutcome, RunResult } from "@savvy-web/sdk/plan";
import { ChangesDocument, ChangesIdentity, MAX_CHANGED_PATHS, MAX_CHANGES_BYTES } from "@savvy-web/sdk/plan";
import { Array as Arr, Data, Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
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
	readonly reason: Refusal["reason"] | "git" | "read" | "write" | "runner" | "upload" | "npm";
	readonly message: string;
	/** What had been uploaded before the failure. */
	readonly uploaded?: ReadonlyArray<ArtifactResult>;
	/** The outcome of each package, when they had been packed before the failure. */
	readonly packages?: ReadonlyArray<PackageOutcome>;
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

/** The paths handed to one git call, which keeps its argument list well under the system's limit. */
const GIT_BATCH = 100;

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

/** The document's text: the artifact's file is exactly this. */
export const encodeChanges = (document: ChangesDocument): string => JSON.stringify(document);

type Refusal = ArtifactRefusal & {
	readonly reason: Exclude<ArtifactRefusal["reason"], "unreadable" | "scratch">;
};

const refuse = (refusal: Refusal) =>
	Effect.fail(new ArtifactStepError({ reason: refusal.reason, message: formatArtifactRefusal(refusal) }));

const scratchFailed = () =>
	new ArtifactStepError({ reason: "write", message: formatArtifactRefusal({ reason: "scratch" }) });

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

/** A `-z` raw diff: `:<old mode> <new mode> <old id> <new id> <status>` and then the path, record by record. */
const rawDiff = (output: Uint8Array) => {
	const found = records(output);
	return Array.from({ length: found.length >> 1 }, (_, index) => {
		const meta = new TextDecoder().decode(found[2 * index]);
		const [before = "", after = "", id = ""] = meta.slice(1).split(" ");
		return { before, after, id, name: found[2 * index + 1] ?? new Uint8Array() };
	});
};

/** The document and the paths that differ and are not in it. */
export interface CollectedChanges {
	readonly document: ChangesDocument;
	/** In the document's order. */
	readonly leftOut: ReadonlyArray<string>;
}

/**
 * {@link collectChanges}, with the paths `leaveOut` names kept out of the document and answered beside it.
 *
 * @remarks
 * A path that is left out is never refused: it is not written anywhere, whatever it has become, and it counts to no
 * limit of the document.
 */
export const collectChangesLeaving = (
	options: ChangesOptions,
	leaveOut: (path: string) => boolean,
): Effect.Effect<
	CollectedChanges,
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
				.pipe(Effect.mapError(scratchFailed));
			const childEnvironment = (set: Readonly<Record<string, string>>) =>
				ChildEnv.withhold(options.environment, {
					names: [...ChildEnv.actionAndStepPrivate.names, ...REPOSITORY_VARIABLES],
					prefixes: ChildEnv.actionAndStepPrivate.prefixes,
					platform: platformOf(options.os),
					set: {
						GIT_INDEX_FILE: path.join(scratch, "index"),
						GIT_LITERAL_PATHSPECS: "1",
						GIT_NO_REPLACE_OBJECTS: "1",
						GIT_WORK_TREE: options.workspace,
						...set,
					},
				});

			const config = [...GIT_CONFIG, "-c", `safe.directory=${options.workspace}`];

			/**
			 * `git <args>` in the workspace, its stdout as bytes. `maxRecords` stops a listing as soon as it holds more
			 * NUL-terminated records than that, so an enormous one is not read whole.
			 */
			const git = (
				args: readonly [string, ...Array<string>],
				{ maxRecords = Number.POSITIVE_INFINITY, set = {} as Readonly<Record<string, string>> } = {},
			) =>
				Effect.scoped(
					Effect.gen(function* () {
						const failed = (code?: number) =>
							new ArtifactStepError({ reason: "git", message: formatGitFailed(args[0], code) });
						const handle = yield* spawner
							.spawn(
								ChildProcess.make("git", [...config, ...args], {
									...childEnvironment(set),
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

			/** The ids of the files' bytes as they are on disk. */
			const hashes = (names: ReadonlyArray<string>) =>
				git(["hash-object", "--no-filters", "--", ...names]).pipe(
					Effect.map((output) => new TextDecoder().decode(output).split("\n")),
				);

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

			// The commit's own paths that git calls changed. The listing is read whole: it cannot be longer than the commit,
			// and how many of its paths count is only known once those still holding the committed bytes are dropped.
			const modified: Array<{ readonly name: string; readonly id: string }> = [];
			for (const { before, after, id, name } of rawDiff(
				yield* git(["diff-files", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none"]),
			)) {
				const changed = yield* decodePath(name);
				if (leaveOut(changed)) {
					changes.set(changed, after === ABSENT_MODE);
					continue;
				}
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
				modified.push({ name: changed, id });
			}

			// The private index has no record of the checkout, so git also lists an untouched file whose committed bytes its
			// attributes would no longer make. A file that holds exactly the committed blob does not differ from the commit.
			// It is hashed only when it is a regular file (never a pipe) of the blob's own size, so what is read for a file
			// that turns out unchanged is bounded by what the commit already holds at that path, and a file that grew is
			// left to the size limit unread.
			for (const batch of Arr.chunksOf(modified, GIT_BATCH)) {
				const names = batch.map((file) => file.name);
				const sizes = new Map(
					records(yield* git(["ls-tree", "-r", "-l", "-z", options.commit, "--", ...names])).map((record) => {
						const [, , id = "", size = ""] = new TextDecoder().decode(record).split(/\s+/u, 4);
						return [id, Number(size)] as const;
					}),
				);
				const sameSize: Array<(typeof batch)[number]> = [];
				for (const file of batch) {
					const info = yield* fs.lstat(at(file.name)).pipe(Effect.mapError(unreadable(file.name)));
					if (info.type === "File" && Number(info.size) === sizes.get(file.id)) sameSize.push(file);
					else changes.set(file.name, false);
				}
				if (sameSize.length === 0) continue;
				const raw = yield* hashes(sameSize.map((file) => file.name));
				for (const [index, file] of sameSize.entries()) {
					if (raw[index] !== file.id) changes.set(file.name, false);
				}
			}

			// What the commit does not hold: what is untracked and not ignored, and what a command committed.
			const untracked = yield* git(
				["ls-files", "-z", "--others", "--exclude-per-directory=.gitignore", "--full-name"],
				{
					maxRecords: MAX_CHANGED_PATHS,
				},
			).pipe(Effect.flatMap((output) => Effect.forEach(records(output), decodePath)));
			// A new submodule pointer a command committed shows nowhere else when the submodule is not populated.
			const committed: Array<string> = [];
			for (const { before, after, name } of rawDiff(
				yield* git(["diff-tree", "-r", "-z", "--no-abbrev", "--no-renames", options.commit, "HEAD"]),
			)) {
				if (before === GITLINK_MODE || after === GITLINK_MODE) {
					const pointer = yield* decodePath(name);
					if (!leaveOut(pointer)) return yield* refuse({ reason: "submodule", path: pointer });
					changes.set(pointer, after === ABSENT_MODE);
					continue;
				}
				if (before !== ABSENT_MODE) continue;
				committed.push(yield* decodePath(name));
				if (committed.length > MAX_CHANGED_PATHS) return yield* refuse({ reason: "too-many-paths" });
			}
			const others = new Set(untracked);
			const added: Array<string> = [];
			for (const candidate of new Set([...untracked, ...committed])) {
				if (leaveOut(candidate)) {
					if (others.has(candidate) || (yield* presentExactly(candidate))) {
						changes.set(candidate.replace(/\/$/u, ""), false);
					}
					continue;
				}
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
				for (const record of records(yield* git(["ls-files", "-z", "--full-name"]))) {
					// A tracked name that is not UTF-8 is none of the new names, and nothing here would list it.
					const tracked = decodeStrictly(record);
					if (
						tracked !== undefined &&
						folded.has(tracked.toLowerCase()) &&
						changes.get(tracked) !== true &&
						!(yield* presentExactly(tracked))
					) {
						changes.set(tracked, true);
					}
				}
			}

			const leftOut = [...changes.keys()].filter(leaveOut).sort();
			for (const name of leftOut) changes.delete(name);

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

			// The blobs that adding writes go to a store in the scratch directory, which reads the repository's own as an
			// alternate, so nothing is written into the repository.
			const objects = path.join(scratch, "objects");
			const [repositoryObjects = ""] = new TextDecoder()
				.decode(yield* git(["rev-parse", "--git-path", "objects"]))
				.split("\n");
			yield* fs
				.makeDirectory(path.join(objects, "info"), { recursive: true })
				.pipe(
					Effect.andThen(
						fs.writeFileString(
							path.join(objects, "info", "alternates"),
							`${path.resolve(options.workspace, repositoryObjects)}\n`,
						),
					),
					Effect.mapError(scratchFailed),
				);

			// A commit holds what git's clean step makes of a file, and the document holds what is on disk. Adding to the
			// private index is how git itself decides that: unlike `hash-object` it keeps CRLF the committed file already has.
			for (const batch of Arr.chunksOf(contents, GIT_BATCH)) {
				const raw = yield* hashes(batch);
				yield* git(["update-index", "--add", "--replace", "--", ...batch], { set: { GIT_OBJECT_DIRECTORY: objects } });
				const staged = new Map(
					records(yield* git(["ls-files", "-s", "-z", "--full-name", "--", ...batch])).map((record) => {
						const [meta = "", name = ""] = new TextDecoder().decode(record).split(/\t(.*)/su);
						return [name, meta.split(" ")[1]] as const;
					}),
				);
				const converted = batch.find((name, index) => staged.get(name) !== raw[index]);
				if (converted !== undefined) return yield* refuse({ reason: "converted", path: converted });
			}

			const empty = { $schema: ChangesIdentity.$id, commit: options.commit };
			let total = Buffer.byteLength(encodeChanges(new ChangesDocument({ ...empty, files: [] })));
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
				total += Buffer.byteLength(JSON.stringify(file)) + (files.length === 0 ? 0 : 1);
				if (total > MAX_CHANGES_BYTES) return yield* refuse({ reason: "too-large" });
				files.push(file);
			}
			return { document: new ChangesDocument({ ...empty, files }), leftOut };
		}),
	);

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
	Effect.map(
		collectChangesLeaving(options, () => false),
		(found) => found.document,
	);
