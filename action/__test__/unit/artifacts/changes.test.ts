import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Result } from "effect";
import { collectChanges, encodeChanges } from "../../../src/artifacts/changes.js";
import { MAX_CHANGES_BYTES } from "../../../src/contract/changes.js";
import { makeRepository, repositoryEnvironment, shell } from "../../utils/repository.js";

/**
 * `collectChanges` against real git repositories on a real file system: what a release lane's commands leave is what
 * the document says, byte for byte, or the collection fails and names the path.
 */

const SEED = [
	"printf 'one\\n' > kept",
	"printf 'two\\n' > changed",
	"printf 'three\\n' > removed",
	"printf 'four\\n' > renamed",
	"mkdir dir && printf 'x\\n' > dir/x",
	"printf 'ignored*\\n' > .gitignore",
].join("\n");

interface Arrangement {
	readonly seed?: string;
	/** What runs after the commit, as the plan's operations would. */
	readonly change?: string;
	/** Added to the environment the action was started with. */
	readonly environment?: Record<string, string>;
	/** Makes `../other`, another working tree of the repository, after the commit; it is then the one collected from. */
	readonly from?: string;
	/** `bash` lines a stand-in `git` on `PATH` runs before the real one, with the call's arguments as `"$@"`. */
	readonly shim?: string;
}

const collect = (arrangement: Arrangement) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const repository = yield* makeRepository(arrangement.seed ?? SEED);
			let workspace = repository.workspace;
			if (arrangement.from !== undefined) {
				shell(repository.workspace, arrangement.from);
				workspace = `${repository.workspace}/../other`;
			}
			const environment: Record<string, string> = { ...repositoryEnvironment, ...arrangement.environment };
			const calls = `${repository.temp}/../calls`;
			if (arrangement.shim !== undefined) {
				const bin = `${repository.temp}/../bin`;
				const real = shell(repository.workspace, "command -v git");
				yield* fs.makeDirectory(bin);
				yield* fs.writeFileString(
					`${bin}/git`,
					`#!/bin/bash\nprintf '%s\\n' "$*" >> '${calls}'\n${arrangement.shim}\nexec '${real}' "$@"\n`,
					{ mode: 0o755 },
				);
				environment.PATH = `${bin}:${environment.PATH}`;
			}
			shell(workspace, arrangement.change ?? "true");
			const reads: Array<string> = [];
			const staged = () => shell(workspace, "test ! -e .git || git ls-files -v --stage");
			const objects = () => shell(workspace, "test ! -e .git || git count-objects -v");
			const stored = objects();
			const before = staged();
			const outcome = yield* collectChanges({
				workspace,
				commit: repository.commit,
				tempDirectory: repository.temp,
				environment,
				os: "Linux",
			}).pipe(
				Effect.provideService(FileSystem.FileSystem, {
					...fs,
					readFile: (file) => Effect.sync(() => reads.push(file)).pipe(Effect.andThen(fs.readFile(file))),
				}),
				Effect.result,
			);
			const git = arrangement.shim === undefined ? "" : yield* fs.readFileString(calls);
			return {
				git,
				objects: [stored, objects()],
				outcome,
				reads,
				repository,
				index: { before, after: staged() },
				left: yield* fs.readDirectory(repository.temp),
			};
		}),
	).pipe(Effect.provide(NodeServices.layer));

/** The document's files; fails the test when the collection failed. */
const filesOf = (arrangement: Arrangement) =>
	collect(arrangement).pipe(
		Effect.map((run) => {
			if (Result.isFailure(run.outcome)) assert.fail(run.outcome.failure.message);
			assert.strictEqual(run.outcome.success.commit, run.repository.commit);
			return run.outcome.success.files;
		}),
	);

const refusalOf = (arrangement: Arrangement) =>
	collect(arrangement).pipe(
		Effect.map((run) => {
			if (Result.isSuccess(run.outcome)) assert.fail(`collected ${encodeChanges(run.outcome.success)}`);
			return { ...run.outcome.failure, message: run.outcome.failure.message, reads: run.reads };
		}),
	);

const added = (path: string, content: string) => ({ path, content });
const deleted = (path: string) => ({ path, deleted: true as const });

describe("collectChanges", () => {
	it.live("lists added, changed, deleted and renamed files, and leaves ignored and unchanged ones out", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: [
					"printf 'new\\n' > added",
					"printf 'TWO\\n' > changed",
					"rm removed",
					"mv renamed moved",
					"printf 'x' > ignored-file",
					"mkdir -p sub/deep && printf 'd\\n' > sub/deep/file",
					"touch kept",
					"mkdir empty-directory",
				].join("\n"),
			});
			assert.deepStrictEqual(files, [
				added("added", "new\n"),
				added("changed", "TWO\n"),
				added("moved", "four\n"),
				deleted("removed"),
				deleted("renamed"),
				added("sub/deep/file", "d\n"),
			]);
		}),
	);

	it.live("is empty when nothing changed, and leaves nothing in the temp directory", () =>
		Effect.gen(function* () {
			const run = yield* collect({});
			assert.isTrue(Result.isSuccess(run.outcome));
			if (Result.isSuccess(run.outcome)) assert.deepStrictEqual(run.outcome.success.files, []);
			assert.deepStrictEqual(run.left, []);
		}),
	);

	it.live("lists what a command committed, an ignored file it forced in included", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: [
					"printf 'TWO\\n' > changed",
					"rm removed",
					"printf 'new\\n' > added",
					"printf 'forced\\n' > ignored-forced",
					"printf 'gone\\n' > ignored-gone",
					"git add -A",
					"git add -f ignored-forced ignored-gone",
					"git commit -q -m release",
					"rm ignored-gone",
				].join("\n"),
			});
			assert.deepStrictEqual(files, [
				added("added", "new\n"),
				added("changed", "TWO\n"),
				added("ignored-forced", "forced\n"),
				deleted("removed"),
			]);
		}),
	);

	it.live("does not depend on the index the commands left, and leaves it as it was", () =>
		Effect.gen(function* () {
			const run = yield* collect({
				change: [
					"git update-index --skip-worktree changed",
					"git update-index --assume-unchanged removed",
					"printf 'TWO\\n' > changed",
					"rm removed",
					"printf 'staged\\n' > kept && git add kept && printf 'one\\n' > kept",
					"git rm -q --cached renamed",
					"printf 'n\\n' > intended && git add -N intended",
					"printf 'i\\n' > ignored-staged && git add -f ignored-staged",
				].join("\n"),
			});
			if (Result.isFailure(run.outcome)) assert.fail(run.outcome.failure.message);
			assert.deepStrictEqual(run.outcome.success.files, [
				added("changed", "TWO\n"),
				added("intended", "n\n"),
				deleted("removed"),
			]);
			assert.strictEqual(run.index.before, run.index.after);
			assert.match(run.index.after, /^S .*\tchanged$/mu);
		}),
	);

	it.live("does not let the repository's configuration or a replaced commit hide a change", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: [
					"printf 'TWO\\n' > changed",
					"git config core.autocrlf true",
					"printf 'one\\r\\n' > kept",
					'git add changed && git replace HEAD "$(git commit-tree "$(git write-tree)" -m other)"',
					// A hook on the index, which would leave a file behind if the collection ran it.
					"printf '#!/bin/sh\\ntouch hooked\\n' > .git/hooks/post-index-change",
					"chmod +x .git/hooks/post-index-change",
				].join("\n"),
			});
			assert.deepStrictEqual(files, [added("changed", "TWO\n"), added("kept", "one\r\n")]);
		}),
	);

	it.live("ignores the variables that point git at another repository or index", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: "printf 'TWO\\n' > changed",
				environment: { GIT_DIR: "/nonexistent", GIT_WORK_TREE: "/nonexistent", GIT_INDEX_FILE: "/nonexistent/i" },
			});
			assert.deepStrictEqual(files, [added("changed", "TWO\n")]);
		}),
	);

	it.live("compares the workspace, whatever working tree the repository's configuration names", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: [
					"printf 'TWO\\n' > changed && printf 'n' > added",
					"git worktree add -q --detach ../elsewhere",
					'git config core.worktree "$PWD/../elsewhere"',
				].join("\n"),
			});
			assert.deepStrictEqual(files, [added("added", "n"), added("changed", "TWO\n")]);
		}),
	);

	it.live("collects from a workspace that belongs to another user", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: "printf 'TWO\\n' > changed",
				environment: { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" },
			});
			assert.deepStrictEqual(files, [added("changed", "TWO\n")]);
		}),
	);

	it.live("counts whitespace and line endings as changes", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: "printf 'one \\n' > kept\nprintf 'two\\r\\n' > changed\nprintf 'three' > removed",
			});
			assert.deepStrictEqual(files, [
				added("changed", "two\r\n"),
				added("kept", "one " + "\n"),
				added("removed", "three"),
			]);
		}),
	);

	it.live("leaves a file that only the checkout's line-ending conversion touched", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				seed: "printf '*.bat text eol=crlf\\n' > .gitattributes\nprintf 'a\\r\\n' > run.bat",
				change: "rm run.bat && git checkout -q run.bat",
			});
			assert.deepStrictEqual(files, []);
		}),
	);

	it.live("lists paths with spaces, quotes, a line break and non-ASCII characters exactly", () =>
		Effect.gen(function* () {
			const names = ["a b", "q\"u'ote", "line\nbreak", "räksmörgås", "back\\slash", " lead", "\ttab"];
			const files = yield* filesOf({
				seed: "git config core.quotePath true\nprintf 'o\\n' > 'old é'",
				change: [
					...names.map((name) => `printf 'x' > $'${name.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`),
					"rm 'old é'",
				].join("\n"),
			});
			assert.deepStrictEqual(
				files,
				[...names, "old é"].sort().map((name) => (name === "old é" ? deleted(name) : added(name, "x"))),
			);
		}),
	);

	for (const [route, change] of [
		["core.excludesFile", "printf 'hidden\\n' > ../excludes && git config core.excludesFile \"$PWD/../excludes\""],
		[".git/info/exclude", "printf 'hidden\\n' >> .git/info/exclude"],
	] as const) {
		it.live(`lists a file that ${route} would ignore`, () =>
			Effect.gen(function* () {
				const files = yield* filesOf({ change: `${change}\nprintf 'h' > hidden` });
				assert.deepStrictEqual(files, [added("hidden", "h")]);
			}),
		);
	}

	it.live("lists a file that the runner's own global ignore file would ignore", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const home = yield* fs.makeTempDirectoryScoped({ prefix: "silk-home-" });
			yield* fs.makeDirectory(`${home}/.config/git`, { recursive: true });
			yield* fs.writeFileString(`${home}/.config/git/ignore`, "hidden\n");
			const files = yield* filesOf({ change: "printf 'h' > hidden", environment: { HOME: home } });
			assert.deepStrictEqual(files, [added("hidden", "h")]);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	it.live("honours a nested .gitignore and a negation in the repository's own", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				seed: `${SEED}\nprintf 'ignored*\\n!ignored-kept\\n' > .gitignore\nprintf '*.log\\n!keep.log\\n' > dir/.gitignore`,
				change:
					"printf 'n' > ignored-other; printf 'k' > ignored-kept; printf 'a' > dir/a.log; printf 'b' > dir/keep.log; printf 'c' > top.log",
			});
			assert.deepStrictEqual(files, [added("dir/keep.log", "b"), added("ignored-kept", "k"), added("top.log", "c")]);
		}),
	);

	it.live("goes by a .gitignore a command wrote, which is listed unless it ignores itself", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: [
					"printf 'hidden\\n' >> .gitignore && printf 'h' > hidden",
					"mkdir sub && printf '*\\n' > sub/.gitignore && printf 's' > sub/file",
				].join("\n"),
			});
			assert.deepStrictEqual(files, [added(".gitignore", "ignored*\nhidden\n")]);
		}),
	);

	it.live("sorts by UTF-16 code unit, which is not git's byte order", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({ change: "printf 'x' > Ａ\nprintf 'x' > 😀" });
			assert.deepStrictEqual(
				files.map((file) => file.path),
				["😀", "Ａ"],
			);
		}),
	);

	it.live("lists a rename by case alone as one deletion and one new file", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				change: "mv kept tmp && mv tmp Kept\nmv dir tmp && mv tmp Dir",
			});
			assert.deepStrictEqual(files, [added("Dir/x", "x\n"), added("Kept", "one\n"), deleted("dir/x"), deleted("kept")]);
		}),
	);

	it.live("keeps a byte order mark, and the content encodes back to the bytes on disk", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({ change: "printf '\\xef\\xbb\\xbfa\\0b \\xf0\\x9f\\x98\\x80' > bom" });
			const [file] = files;
			assert.isTrue(file !== undefined && "content" in file);
			if (file === undefined || !("content" in file)) return;
			assert.deepStrictEqual(
				[...new TextEncoder().encode(file.content)],
				[0xef, 0xbb, 0xbf, 0x61, 0x00, 0x62, 0x20, 0xf0, 0x9f, 0x98, 0x80],
			);
		}),
	);

	it.live("lists the deletion of a symbolic link and of an executable file", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({
				seed: `${SEED}\nln -s kept link\nprintf 'e' > run && chmod +x run`,
				change: "rm link run",
			});
			assert.deepStrictEqual(files, [deleted("link"), deleted("run")]);
		}),
	);

	it.live("lists a changed executable file whose mode is unchanged", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({ seed: "printf 'e' > run && chmod +x run", change: "printf 'f' > run" });
			assert.deepStrictEqual(files, [added("run", "f")]);
		}),
	);

	// CRLF committed with no attributes, and attributes added after it without renormalizing.
	const crlfUnder = (attributes: string) =>
		[
			"printf 'a\\r\\n' > f",
			"git add f && git commit -qm crlf",
			// Kept out of the seed's last `git add -A`, which would otherwise normalize a file git still thinks is new.
			"git update-index --skip-worktree f",
			`printf '${attributes}\\n' > .gitattributes`,
		].join("\n");

	it.live("lists CRLF that git keeps because the committed file has it", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({ seed: crlfUnder("* text=auto"), change: "printf 'b\\r\\n' > f" });
			assert.deepStrictEqual(files, [added("f", "b\r\n")]);
		}),
	);

	it.live(
		"takes a name that reads as a pathspec literally, and lists files and directories replaced by one another",
		() =>
			Effect.gen(function* () {
				const files = yield* filesOf({
					change: [
						// Read as pathspecs, these would match other files, and the last would leave some out.
						"printf 'x' > ':(glob)*' && printf 'y' > 'a*' && printf 'z' > ':!a*'",
						"rm kept && mkdir kept && printf 'in' > kept/inner",
						"rm -r dir && printf 'flat' > dir",
					].join("\n"),
				});
				assert.deepStrictEqual(files, [
					added(":!a*", "z"),
					added(":(glob)*", "x"),
					added("a*", "y"),
					added("dir", "flat"),
					deleted("dir/x"),
					deleted("kept"),
					added("kept/inner", "in"),
				]);
			}),
	);

	for (const [name, from] of [
		["the repository", undefined],
		["a linked worktree", "git worktree add -q --detach ../other"],
		["a shallow clone", 'git clone -q --depth 1 "file://$PWD" ../other'],
	] as const) {
		it.live(`writes no object into the store of ${name}`, () =>
			Effect.gen(function* () {
				const run = yield* collect({
					change: "printf 'TWO\\n' > changed && printf 'new content\\n' > added",
					...(from === undefined ? {} : { from }),
				});
				if (Result.isFailure(run.outcome)) assert.fail(run.outcome.failure.message);
				assert.deepStrictEqual(run.outcome.success.files, [added("added", "new content\n"), added("changed", "TWO\n")]);
				assert.strictEqual(run.objects[1], run.objects[0]);
			}),
		);
	}

	it.live("leaves out an untouched file whose committed bytes the attributes would no longer make", () =>
		Effect.gen(function* () {
			const seed = crlfUnder("f text eol=lf");
			assert.deepStrictEqual(yield* filesOf({ seed }), []);
			assert.deepStrictEqual(yield* filesOf({ seed, change: "touch f\nprintf 'n' > n" }), [added("n", "n")]);
			// The same file changed is still refused: a commit would not hold what is on disk.
			for (const change of ["printf 'b\\r\\n' > f", "printf 'bb\\r\\n' > f"]) {
				assert.strictEqual((yield* refusalOf({ seed, change })).reason, "converted");
			}
			assert.strictEqual((yield* refusalOf({ seed, change: "chmod +x f" })).reason, "mode");
		}),
	);

	it.live(
		"counts untouched files of that kind against no limit",
		() =>
			Effect.gen(function* () {
				const files = yield* filesOf({
					seed: [
						`seq 1 2001 | while read -r n; do printf 'a\\r\\n' > "f$n"; done`,
						`head -c ${MAX_CHANGES_BYTES} /dev/zero | tr '\\0' 'a' > big && printf '\\r\\n' >> big`,
						"git add -A && git commit -qm crlf",
						"git ls-files -z | xargs -0 git update-index --skip-worktree",
						"printf '* text eol=lf\\n' > .gitattributes",
					].join("\n"),
					change: "printf 'n' > n",
				});
				assert.deepStrictEqual(files, [added("n", "n")]);
			}),
		// Thousands of files through git take more than the default five seconds on a loaded machine.
		30_000,
	);

	it.live(
		"has the size limit refuse a changed file before git reads it",
		() =>
			Effect.gen(function* () {
				const run = yield* collect({ change: `head -c ${MAX_CHANGES_BYTES + 1} /dev/zero > kept`, shim: "" });
				assert.isTrue(Result.isFailure(run.outcome));
				if (Result.isFailure(run.outcome)) assert.strictEqual(run.outcome.failure.reason, "too-large");
				assert.include(run.git, "diff-files");
				assert.notInclude(run.git, "hash-object");
			}),
		// Ten megabytes written to disk take more than the default five seconds on a slow runner.
		30_000,
	);

	it.live("passes over a tracked name that is not UTF-8 when it compares names by case", () =>
		Effect.gen(function* () {
			// Not every file system here holds such a name, so a stand-in git adds one to the listing of tracked paths.
			const files = yield* filesOf({
				change: "printf 'n' > n",
				shim: `[[ "$*" != *"ls-files -z --full-name" ]] || printf 'bad\\xff\\0'`,
			});
			assert.deepStrictEqual(files, [added("n", "n")]);
		}),
	);

	const SUBMODULE = [
		"git init -q ../library && (cd ../library && git commit -q --allow-empty -m one)",
		"git -c protocol.file.allow=always submodule add -q ../library vendored",
		"ln -s kept link",
		"printf 'k' > kept",
		"printf 'e' > run && chmod +x run",
		"printf 'p' > plain",
	].join("\n");

	it.live("leaves an unchanged symbolic link and an unpopulated submodule alone", () =>
		Effect.gen(function* () {
			const files = yield* filesOf({ seed: SUBMODULE, change: "rm -rf vendored && mkdir vendored" });
			assert.deepStrictEqual(files, []);
		}),
	);

	const refusals: ReadonlyArray<readonly [name: string, change: string, reason: string, path: string, seed?: string]> =
		[
			["a new symbolic link", "ln -s kept new-link", "symlink", "new-link", SUBMODULE],
			["a committed symbolic link", "ln -s kept new-link && git add -A && git commit -qm l", "symlink", "new-link"],
			["a symbolic link pointed elsewhere", "ln -sfn plain link", "symlink", "link", SUBMODULE],
			["a file turned into a symbolic link", "ln -sf kept plain", "symlink", "plain", SUBMODULE],
			["a symbolic link turned into a file", "rm link && printf 'k' > link", "symlink", "link", SUBMODULE],
			["a directory turned into a symbolic link", "mv dir ignored-dir && ln -s ignored-dir dir", "symlink", "dir"],
			["a moved submodule", "cd vendored && git commit -q --allow-empty -m two", "submodule", "vendored", SUBMODULE],
			["a removed submodule", "rm -rf vendored", "submodule", "vendored", SUBMODULE],
			["a new repository of its own", "git init -q nested && printf 'f' > nested/f", "submodule", "nested"],
			[
				"a committed new pointer of an unpopulated submodule",
				'rm -rf vendored && mkdir vendored && git update-index --cacheinfo "160000,$(git rev-parse HEAD),vendored" && git commit -qm bump',
				"submodule",
				"vendored",
				SUBMODULE,
			],
			[
				"a committed repository of its own that an ignore rule matches",
				"git init -q ignored-nested && (cd ignored-nested && git commit -q --allow-empty -m one) && git add -f ignored-nested && git commit -qm n",
				"submodule",
				"ignored-nested",
			],
			["a mode change", "chmod +x plain", "mode", "plain", SUBMODULE],
			[
				"a mode change the configuration hides",
				"git config core.fileMode false\nchmod -x run",
				"mode",
				"run",
				SUBMODULE,
			],
			["a new executable file", "printf 'x' > tool && chmod +x tool", "executable", "tool"],
			["a file that is not UTF-8", "printf '\\xff\\xfe' > binary", "not-utf8", "binary"],
			["an encoded surrogate", "printf '\\xed\\xa0\\x80' > surrogate", "not-utf8", "surrogate"],
			["a named pipe in a tracked file's place", "rm kept && mkfifo kept", "not-a-file", "kept"],
			[
				"a file the repository's attributes convert",
				"printf 'b\\r\\n' > run.bat",
				"converted",
				"run.bat",
				"printf '*.bat text eol=crlf\\n' > .gitattributes\nprintf 'a\\r\\n' > run.bat",
			],
		];

	for (const [name, change, reason, path, seed] of refusals) {
		it.live(`refuses ${name} and names it`, () =>
			Effect.gen(function* () {
				const error = yield* refusalOf({ change, ...(seed === undefined ? {} : { seed }) });
				assert.strictEqual(error.reason, reason, error.message);
				assert.include(error.message, `"${path}"`);
			}),
		);
	}

	it.live("refuses a path that is not UTF-8", () =>
		Effect.gen(function* () {
			// In the commit and not on disk, which every file system allows: it is listed as deleted.
			const error = yield* refusalOf({
				seed: "git update-index --add --cacheinfo \"100644,$(printf x | git hash-object -w --stdin),$(printf 'bad\\xff')\"\ngit update-index --skip-worktree \"$(printf 'bad\\xff')\"",
				change: "true",
			});
			assert.strictEqual(error.reason, "path-not-utf8", error.message);
			assert.include(error.message, "bad");
		}),
	);

	it.live("shows a path that holds a line break and a workflow command on one line", () =>
		Effect.gen(function* () {
			const error = yield* refusalOf({ change: "ln -s kept $'x\\n::error::y'" });
			assert.notInclude(error.message, "\n");
			assert.include(error.message, "\\n::error::y");
		}),
	);

	it.live(
		"takes 2,000 paths and refuses 2,001 before anything is read",
		() =>
			Effect.gen(function* () {
				const many = (count: number) => `mkdir many && cd many && seq 1 ${count} | xargs touch`;
				assert.strictEqual((yield* filesOf({ change: many(2000) })).length, 2000);
				const error = yield* refusalOf({ change: many(2001) });
				assert.strictEqual(error.reason, "too-many-paths", error.message);
				assert.include(error.message, "2000");
				assert.deepStrictEqual(error.reads, []);
				// Deletions and new files together.
				const mixed = yield* refusalOf({
					seed: "seq 1 1001 | xargs touch",
					change: "rm *\nseq 2001 3000 | xargs touch",
				});
				assert.strictEqual(mixed.reason, "too-many-paths", mixed.message);
			}),
		// Thousands of files through git take more than the default five seconds on a loaded machine.
		30_000,
	);

	it.live(
		"takes a document of exactly the limit and refuses one byte more",
		() =>
			Effect.gen(function* () {
				const writing = (bytes: number) => `head -c ${bytes} /dev/zero | tr '\\0' 'a' > big\nprintf 'b' > small`;
				const sample = yield* collect({ change: writing(1) });
				assert.isTrue(Result.isSuccess(sample.outcome));
				if (Result.isFailure(sample.outcome)) return;
				const fit = MAX_CHANGES_BYTES - new TextEncoder().encode(encodeChanges(sample.outcome.success)).length + 1;
				const exact = yield* collect({ change: writing(fit) });
				assert.isTrue(Result.isSuccess(exact.outcome));
				if (Result.isSuccess(exact.outcome)) {
					assert.strictEqual(new TextEncoder().encode(encodeChanges(exact.outcome.success)).length, MAX_CHANGES_BYTES);
				}
				const over = yield* refusalOf({ change: writing(fit + 1) });
				assert.strictEqual(over.reason, "too-large", over.message);
				assert.include(over.message, String(MAX_CHANGES_BYTES));
			}),
		// Four collections of ten megabytes each.
		30_000,
	);

	it.live(
		"refuses content that is over the limit by itself without reading any of it",
		() =>
			Effect.gen(function* () {
				const error = yield* refusalOf({
					change: `printf 'x' > a\nhead -c ${MAX_CHANGES_BYTES} /dev/zero > b`,
				});
				assert.strictEqual(error.reason, "too-large", error.message);
				assert.deepStrictEqual(error.reads, []);
			}),
		// Ten megabytes written to disk take more than the default five seconds on a slow runner.
		30_000,
	);

	it.live("fails with git's subcommand and exit code alone when git does", () =>
		Effect.gen(function* () {
			const error = yield* refusalOf({ change: "rm -rf .git" });
			assert.strictEqual(error.reason, "git");
			assert.strictEqual(error.message, "Collecting the changes failed: git read-tree exited with code 128.");
		}),
	);
});
