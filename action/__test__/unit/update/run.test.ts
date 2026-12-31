/**
 * The whole `update` operation, run from the plan to the uploaded document: the failure table of the design (section
 * 4), the order of the steps, the quiet run, the bounds and the time limit.
 */

import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ToolInstallerError } from "@effected/github-actions";
import type { SetupBiome } from "@savvy-web/sdk/plan";
import {
	ActionIdentity,
	MAX_UPDATE_MOVES,
	PlanCache,
	RunResult,
	SetupBiomeConfig,
	SetupBiomeVersion,
} from "@savvy-web/sdk/plan";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { RunFailedError } from "../../../src/program.js";
import { DependencyCache, DependencyCacheState } from "../../../src/setup/dependency-cache.js";
import type { ProvisionFileCall } from "../../utils/runtimes.js";
import { biomeVersionScript, stageBinary } from "../../utils/runtimes.js";
import { seed } from "../../utils/update.js";
import type { UpdateRun } from "../../utils/update-program.js";
import { lockWith, member, runUpdatePlan, writes } from "../../utils/update-program.js";

const why = (exit: Exit.Exit<unknown, unknown>): string => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");

const failure = (exit: Exit.Exit<unknown, unknown>): unknown =>
	Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;

const biomeConfig = (version: string): string =>
	`${JSON.stringify({ $schema: `https://biomejs.dev/schemas/${version}/schema.json` }, null, "\t")}\n`;

/** A script that leaves a file behind, so that a case can tell it ran. */
const TOUCH_ONE = "printf 'one\\n' > one.txt";

describe("an update that succeeds", () => {
	it.live("moves, installs, writes the changeset, runs the scripts and uploads, in that order", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				operation: { after: ["one", "two"] },
				pnpm: { scripts: { one: TOUCH_ONE, two: "printf 'two\\n' > two.txt" } },
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.steps, [
				"resolve: success",
				"install: success",
				"renovate: success",
				"changesets: success",
				"after one: success",
				"after two: success",
				"collect: success",
			]);
			assert.deepStrictEqual(run.pnpmCalls, [
				"pm clean --lockfile",
				"install --no-frozen-lockfile",
				"run one",
				"run two",
			]);
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.strictEqual(run.result.conclusion, "success");
			assert.deepStrictEqual(run.report?.moves, [{ kind: "dependency", name: "thing", from: "^1.0.0", to: "^2.0.0" }]);
			assert.isUndefined(run.report?.omitted);
			assert.isUndefined(run.report?.notes);
			assert.deepStrictEqual(run.paths, [
				".changeset/a-deps.md",
				"one.txt",
				"packages/a/package.json",
				"pnpm-lock.yaml",
				"two.txt",
			]);
			assert.include(run.contentOf(".changeset/a-deps.md") as string, "thing");
			assert.strictEqual(run.contentOf("pnpm-lock.yaml"), lockWith("6.0.0"));
			assert.deepStrictEqual(
				run.result.artifacts?.map((each) => each.name),
				["changes-2"],
			);
			assert.deepStrictEqual(
				run.result.phases.map((phase) => `${phase.name}:${phase.conclusion}`),
				["plan:success", "checkout:success", "setup:success", "operations:success", "artifacts:success"],
			);
			// The events, the log and the summary.
			assert.deepStrictEqual(
				run.events.map((event) => event.type),
				["operation-started", "operation-finished", "run-finished"],
			);
			assert.isTrue(run.lines.some((line) => line.message === "Moved dependency thing from ^1.0.0 to ^2.0.0"));
			assert.isTrue(run.lines.some((line) => line.message === "Update step install: success"));
			assert.isTrue(run.lines.some((line) => line.message === "Update: success"));
			const summary = run.outputs.summaries.join("\n");
			assert.include(summary, "thing");
			assert.include(summary, "^2.0.0");
			// The result the bot reads is the contract's.
			Schema.decodeUnknownSync(RunResult)(JSON.parse(JSON.stringify(run.result)), { onExcessProperty: "error" });
			assert.include(JSON.stringify(run.result), ActionIdentity.$id);
		}),
	);

	it.live("says so and writes nothing when nothing moved", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: { "packages/a/package.json": member({ thing: "^2.0.0" }) },
				operation: { after: ["one"] },
				pnpm: { scripts: { one: TOUCH_ONE } },
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.steps, [
				"resolve: success",
				"install: skipped",
				"renovate: skipped",
				"changesets: skipped",
				"after one: skipped",
				"collect: success",
			]);
			assert.deepStrictEqual(run.pnpmCalls, []);
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.deepStrictEqual(run.report?.moves, []);
			assert.deepStrictEqual(run.upload.uploads, []);
			assert.isUndefined(run.result.artifacts);
			assert.isTrue(run.lines.some((line) => line.message === "Nothing moved."));
			assert.isTrue(
				run.lines.some(
					(line) => line.message === "Step: Artifacts — SKIPPED: nothing differs from the checked-out commit",
				),
			);
			assert.include(run.outputs.summaries.join("\n"), "Nothing moved.");
		}),
	);

	it.live("renovates a repository where nothing moved, and uploads what that changed", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: {
					"packages/a/package.json": member({ thing: "^2.0.0" }),
					"pnpm-lock.yaml": lockWith("6.0.0", "committed"),
					"biome.json": biomeConfig("1.9.4"),
				},
				operation: { versions: { biome: "2.0.0" } },
				registry: seed({ thing: { versions: ["2.0.0"] }, "@biomejs/biome": { versions: ["2.0.0", "2.6.11"] } }),
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.pnpmCalls, []);
			assert.strictEqual(run.stepNamed("renovate")?.conclusion, "success");
			// No manifest states Biome, so the operation's is what the schema moves to.
			assert.deepStrictEqual(run.paths, ["biome.json"]);
			assert.include(run.contentOf("biome.json") as string, "/2.0.0/");
		}),
	);
});

describe("an update whose step fails", () => {
	it.live("resolving one package: everything else moves and is uploaded", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: { "packages/a/package.json": member({ gone: "^1.0.0", thing: "^1.0.0" }) },
				operation: { dependencies: { thing: "latest", gone: "latest" } },
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.steps, [
				"resolve: failure",
				"install: success",
				"renovate: success",
				"changesets: success",
				"collect: success",
			]);
			assert.include(run.stepNamed("resolve")?.output as string, "gone");
			assert.deepStrictEqual(
				run.report?.held.map((held) => [held.name, held.reason]),
				[["gone", "not-found"]],
			);
			assert.strictEqual(run.operation?.conclusion, "failure");
			assert.strictEqual(run.result.conclusion, "failure");
			assert.include(run.contentOf("packages/a/package.json") as string, '"thing": "^2.0.0"');
			assert.include(run.contentOf("packages/a/package.json") as string, '"gone": "^1.0.0"');
		}),
	);

	it.live("the install: the manifests go up with the old lockfile, nothing is renovated or run after", () =>
		Effect.gen(function* () {
			// The committed lockfile names a Silk, so the renovation would run if the failed install did not stop it.
			const committed = lockWith("6.0.0", "committed");
			const run = yield* runUpdatePlan({
				files: { "pnpm-lock.yaml": committed },
				operation: { after: ["one", "two"] },
				pnpm: { install: "printf 'BROKEN INSTALL\\n'; printf 'junk' > pnpm-lock.yaml; exit 1" },
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.steps, [
				"resolve: success",
				"install: failure",
				"renovate: skipped",
				"changesets: success",
				"after one: skipped",
				"after two: skipped",
				"collect: success",
			]);
			assert.include(run.stepNamed("install")?.output as string, "BROKEN INSTALL");
			assert.strictEqual(run.operation?.conclusion, "failure");
			assert.deepStrictEqual(run.paths, [".changeset/a-deps.md", "packages/a/package.json"]);
			assert.strictEqual(run.lockfile, committed);
		}),
	);

	it.live("an after script: what the scripts left is uploaded, and the later scripts still run", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				operation: { after: ["one", "two"] },
				pnpm: { scripts: { one: `${TOUCH_ONE}; exit 3`, two: "printf 'two\\n' > two.txt" } },
			});
			assert.deepStrictEqual(run.steps.slice(4), ["after one: failure", "after two: success", "collect: success"]);
			assert.strictEqual(run.stepNamed("after", "one")?.exitCode, 3);
			assert.includeMembers([...run.paths], ["one.txt", "two.txt", "packages/a/package.json"]);
			assert.strictEqual(run.operation?.conclusion, "failure");
			// An inline plan has no one else to tell: its job fails, after the upload.
			assert.instanceOf(failure(run.exit), RunFailedError);
			assert.lengthOf(run.upload.uploads, 1);
		}),
	);

	it.live("the renovation: what it left is uploaded", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: { ".changeset/config.json": "{ not json" },
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.strictEqual(run.stepNamed("renovate")?.conclusion, "failure");
			assert.include(run.paths, "packages/a/package.json");
			assert.strictEqual(run.operation?.conclusion, "failure");
		}),
	);

	it.live("the changesets: everything but changesets is uploaded", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				operation: { after: ["one"] },
				pnpm: { scripts: { one: TOUCH_ONE } },
				arrange: (workspace) => {
					chmodSync(`${workspace}/.changeset`, 0o555);
					return () => chmodSync(`${workspace}/.changeset`, 0o755);
				},
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.strictEqual(run.stepNamed("changesets")?.conclusion, "failure");
			assert.strictEqual(run.stepNamed("after", "one")?.conclusion, "success");
			assert.deepStrictEqual(run.paths, ["one.txt", "packages/a/package.json", "pnpm-lock.yaml"]);
			assert.strictEqual(run.operation?.conclusion, "failure");
		}),
	);

	it.live("the checkout: nothing is run or uploaded and the job fails", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({ dispatched: true, checkoutFails: true });
			assert.isTrue(Exit.isFailure(run.exit));
			assert.deepStrictEqual(run.upload.uploads, []);
			assert.strictEqual(run.operation?.conclusion, "skipped");
			assert.isUndefined(run.report);
			assert.deepStrictEqual(run.pnpmCalls, []);
		}),
	);

	it.live("the upload: a dispatched plan's job fails too, and the report is not lost", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({ uploadFails: true, dispatched: true });
			assert.isTrue(Exit.isFailure(run.exit));
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.isDefined(run.report);
			assert.strictEqual(run.result.conclusion, "failure");
		}),
	);

	it.live("reading the repository: the step says why, and nothing is written", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({ files: { "package.json": "{ not json" }, dispatched: true });
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.steps, [
				"resolve: failure",
				"install: skipped",
				"renovate: skipped",
				"changesets: skipped",
				"collect: success",
			]);
			assert.include(run.stepNamed("resolve")?.output as string, "package manifests");
			assert.deepStrictEqual(run.upload.uploads, []);
		}),
	);
});

describe("an update's collection", () => {
	it.live("leaves out what differs under .github/ and names it, whatever it is", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: { ".github/skills/.gitignore": "*\n!.gitignore\n", ".github/old.md": "old\n" },
				pnpm: {
					install: [
						writes("pnpm-lock.yaml", lockWith("6.0.0")),
						"printf 'more\\n' >> .github/skills/.gitignore",
						"/bin/rm .github/old.md",
						"/bin/ln -s ../package.json .github/link",
						"printf 'x\\n' > .github/new.sh",
						"/bin/chmod +x .github/new.sh",
						"/bin/chmod +x .github/skills/.gitignore",
					].join("; "),
				},
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.report?.leftOut, [
				".github/link",
				".github/new.sh",
				".github/old.md",
				".github/skills/.gitignore",
			]);
			assert.isFalse(run.paths.some((path) => path.startsWith(".github/")));
			assert.include(run.paths, "packages/a/package.json");
			assert.strictEqual(run.stepNamed("collect")?.conclusion, "success");
		}),
	);

	it.live("uploads what there was before the after scripts when theirs is refused, and marks them failed", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				operation: { after: ["one", "two"] },
				pnpm: {
					scripts: { one: TOUCH_ONE, two: "printf 'x' > run.sh; /bin/chmod +x run.sh" },
				},
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.steps.slice(4), ["after one: success", "after two: failure", "collect: success"]);
			assert.include(run.stepNamed("after", "two")?.output as string, "run.sh");
			assert.strictEqual(run.operation?.conclusion, "failure");
			assert.deepStrictEqual(run.paths, [".changeset/a-deps.md", "packages/a/package.json", "pnpm-lock.yaml"]);
		}),
	);

	it.live("keeps the report when the tree is refused from the start", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				pnpm: { install: `${writes("pnpm-lock.yaml", lockWith("6.0.0"))}; printf 'x' > run.sh; /bin/chmod +x run.sh` },
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.strictEqual(run.stepNamed("collect")?.conclusion, "failure");
			assert.include(run.stepNamed("collect")?.output as string, "run.sh");
			assert.deepStrictEqual(run.upload.uploads, []);
			assert.strictEqual(run.report?.moves.length, 1);
			assert.strictEqual(run.operation?.conclusion, "failure");
			assert.isTrue(
				run.lines.some(
					(line) => line.message === "Step: Artifacts — SKIPPED: the changes of the update could not be collected",
				),
			);
		}),
	);
});

describe("an update's time limit", () => {
	it.live("ends the install as timed_out, skips the rest, and still reports and collects", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				operation: { after: ["one"], timeoutSeconds: 2 },
				pnpm: { install: "/bin/sleep 30" },
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(run.steps, [
				"resolve: success",
				"install: timed_out",
				"renovate: skipped",
				"changesets: skipped",
				"after one: skipped",
				"collect: success",
			]);
			assert.strictEqual(run.operation?.conclusion, "timed_out");
			assert.deepStrictEqual(run.paths, ["packages/a/package.json"]);
		}),
	);

	it.live("ends a script as timed_out and does not run the next", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				operation: { after: ["one", "two"], timeoutSeconds: 3 },
				pnpm: { scripts: { one: `${TOUCH_ONE}; /bin/sleep 30`, two: "printf 'two' > two.txt" } },
				dispatched: true,
			});
			assert.deepStrictEqual(run.steps.slice(4), ["after one: timed_out", "after two: skipped", "collect: success"]);
			assert.include(run.paths, "one.txt");
			assert.notInclude(run.paths, "two.txt");
		}),
	);
});

describe("an update's report at the contract's largest sizes", () => {
	it.live("is cut and cleaned to the bounds, and the result is built", () =>
		Effect.gen(function* () {
			const names = Array.from({ length: 450 }, (_, index) => `d${index}-${"x".repeat(200)}`);
			const long = `.github/${"y".repeat(200)}/${"z".repeat(100)}.md`;
			const run = yield* runUpdatePlan({
				files: { "packages/a/package.json": member(Object.fromEntries(names.map((name) => [name, "^1.0.0"]))) },
				operation: { dependencies: { "*": "latest" }, after: ["one", "two"] },
				registry: seed(Object.fromEntries(names.map((name) => [name, { versions: ["1.0.0", "2.0.0"] }]))),
				pnpm: {
					install: [
						writes("pnpm-lock.yaml", lockWith("6.0.0")),
						"/bin/mkdir -p .github/many",
						'i=0; while [ $i -lt 150 ]; do printf x > ".github/many/$i"; i=$((i+1)); done',
						`/bin/mkdir -p "$(/usr/bin/dirname '${long}')"; printf x > '${long}'`,
						"printf x > '.github/quo\"te'",
					].join("; "),
					scripts: {
						one: "i=0; while [ $i -lt 3000 ]; do printf 'output \\303\\251\\344\\270\\226 \\t \"q\" \\\\ %s\\n' $i; i=$((i+1)); done; exit 1",
						two: "printf 'bytes \\377\\376 \\000 done\\n' >&2; exit 1",
					},
				},
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.lengthOf(run.report?.moves ?? [], MAX_UPDATE_MOVES);
			assert.deepStrictEqual(run.report?.omitted, { moves: 50, held: 0 });
			assert.lengthOf(run.report?.leftOut ?? [], 100);
			assert.notInclude(run.report?.leftOut ?? [], long);
			assert.isBelow(new TextEncoder().encode(run.stepNamed("after", "one")?.output ?? "").length, 4097);
			assert.isDefined(run.stepNamed("after", "two")?.output);
			Schema.decodeUnknownSync(RunResult)(JSON.parse(JSON.stringify(run.result)), { onExcessProperty: "error" });
			// What the bot takes as one event.
			assert.isBelow(run.resultBytes, 512 * 1024);
		}),
	);
});

describe("an update's secrets and store", () => {
	it.live("takes the secrets the action holds out of every step's output", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				supplied: { token: "distinctive-job-token-4b7a" },
				files: { ".npmrc": "//registry.npmjs.org/:_authToken=distinctive-npm-token-91c3\n" },
				operation: { after: ["one"] },
				pnpm: {
					install: "echo distinctive-job-token-4b7a distinctive-npm-token-91c3; exit 1",
				},
				dispatched: true,
			});
			const output = run.stepNamed("install")?.output as string;
			assert.include(output, "***");
			assert.notInclude(output, "distinctive-job-token-4b7a");
			assert.notInclude(output, "distinctive-npm-token-91c3");
			assert.notInclude(JSON.stringify(run.events), "distinctive-npm-token-91c3");
		}),
	);

	/** A cache double that records each restore with what the member manifest held at that moment. */
	const recordingCache = (seen: Array<{ readonly restore: boolean; readonly manifest: string }>) =>
		DependencyCache.layerTest({
			restore: (request) =>
				Effect.sync(() => {
					seen.push({
						restore: request.cache.restore !== false,
						manifest: readFileSync(`${request.workspace}/packages/a/package.json`, "utf8"),
					});
					return {
						outcome: "miss" as const,
						matched: Option.none<string>(),
						problem: Option.none(),
						state: Option.some(
							new DependencyCacheState({
								paths: [request.store],
								restoreKeys: [],
								key: `key-${seen.length}`,
								exact: false,
								installed: false,
							}),
						),
					};
				}),
		});

	const cached: Pick<UpdateRun, "cache"> = { cache: new PlanCache({ read: ["main"], write: "main" }) };

	it.live("restores the store before any edit and keeps it under the new identity after the install", () =>
		Effect.gen(function* () {
			const seen: Array<{ readonly restore: boolean; readonly manifest: string }> = [];
			const run = yield* runUpdatePlan({ ...cached, dependencyCache: recordingCache(seen) });
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			assert.deepStrictEqual(
				seen.map((each) => [each.restore, each.manifest.includes("^2.0.0")]),
				[
					[true, false],
					[false, true],
				],
			);
		}),
	);

	it.live("keeps no new store after a failed install", () =>
		Effect.gen(function* () {
			const seen: Array<{ readonly restore: boolean; readonly manifest: string }> = [];
			yield* runUpdatePlan({ ...cached, dependencyCache: recordingCache(seen), pnpm: { install: "exit 1" } });
			assert.lengthOf(seen, 1);
		}),
	);
});

describe("an update's Biome", () => {
	/** A repository whose member states Biome at `specifier`, with a schema older than any of them. */
	const biome = (specifier: string, versions: ReadonlyArray<string>, young: ReadonlyArray<string> = []) =>
		runUpdatePlan({
			files: {
				"packages/a/package.json": member({ "@biomejs/biome": specifier, thing: "^1.0.0" }),
				"biome.json": biomeConfig("1.9.4"),
			},
			operation: { versions: { biome: "2.0.1" } },
			registry: seed({
				thing: { versions: ["1.0.0", "2.0.0"] },
				...(versions.length === 0 ? {} : { "@biomejs/biome": { versions, young, now: Date.now() } }),
			}),
			dispatched: true,
		});

	for (const [what, versions, young, reason] of [
		["held as too young", ["2.0.0", "2.0.1"], ["2.0.1"], "too-young"],
		["not on the registry", [], [], "not-found"],
	] as const) {
		it.live(`points the schema at the Biome the repository states when the new one is ${what}`, () =>
			Effect.gen(function* () {
				const run = yield* biome("2.0.0", versions, young);
				assert.strictEqual(run.report?.held.find((held) => held.name === "@biomejs/biome")?.reason, reason);
				assert.include(run.contentOf("biome.json") as string, "/2.0.0/");
			}),
		);
	}

	it.live("points the schema at the Biome a moved manifest now states", () =>
		Effect.gen(function* () {
			const run = yield* biome("^2.0.0", ["2.0.0", "2.0.1"]);
			assert.include(run.contentOf("packages/a/package.json") as string, "^2.0.1");
			assert.include(run.contentOf("biome.json") as string, "/2.0.1/");
		}),
	);

	it.live("leaves the schema alone when no manifest states a version and Biome was held", () =>
		Effect.gen(function* () {
			const run = yield* biome(">=2.0.0", ["2.0.0", "2.0.1"]);
			assert.strictEqual(run.report?.held.find((held) => held.name === "@biomejs/biome")?.reason, "unsupported-range");
			assert.notInclude(run.paths, "biome.json");
		}),
	);
});

describe("what an update could not find out", () => {
	it.live("notes config dependency hooks that could not be read", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: {
					"pnpm-workspace.yaml": `packages:\n  - packages/*\nconfigDependencies:\n  pnpm-plugin-x: 1.0.0+sha512-${"a".repeat(86)}==\n`,
				},
				dispatched: true,
			});
			assert.strictEqual(run.report?.notes?.length, 1);
			assert.include(run.report?.notes?.[0] as string, "config dependency hooks");
		}),
	);

	it.live("notes npm settings that could not be read", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				arrange: (workspace) => {
					mkdirSync(`${workspace}/.npmrc`);
					return () => {};
				},
				dispatched: true,
			});
			assert.strictEqual(run.report?.held[0]?.reason, "unreadable");
			assert.isTrue(run.report?.notes?.some((note) => note.includes("npm settings")));
		}),
	);

	it.live("warns once and notes config dependencies the plan names and the repository has not", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				operation: { configDependencies: { "pnpm-plugin-typo": "latest", "pnpm-plugin-gone": "latest" } },
				dispatched: true,
			});
			const note = "The repository has no config dependency the plan names: pnpm-plugin-typo, pnpm-plugin-gone";
			assert.deepStrictEqual(run.report?.notes, [note]);
			assert.lengthOf(
				run.lines.filter((line) => line.message === note),
				1,
			);
			assert.strictEqual(run.operation?.conclusion, "success");
		}),
	);

	it.live("names the files written when writing the moves stopped halfway", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: { "packages/b/package.json": member().replace('"a"', '"b"') },
				arrange: (workspace) => {
					chmodSync(`${workspace}/packages/b/package.json`, 0o444);
					return () => chmodSync(`${workspace}/packages/b/package.json`, 0o644);
				},
				dispatched: true,
			});
			assert.strictEqual(run.stepNamed("resolve")?.conclusion, "failure");
			assert.include(run.stepNamed("resolve")?.output as string, "Written before it stopped: packages/a/package.json");
			assert.deepStrictEqual(run.paths, ["packages/a/package.json"]);
		}),
	);
});

describe("the Biome an update's after scripts run with", () => {
	const fromConfig = new SetupBiomeConfig({ kind: "biome", source: "config" });

	/**
	 * A repository on Biome 2.6.9 that the update moves to 2.6.11, its script writing down the Biome on its `PATH`.
	 * `missing` cannot be installed.
	 */
	const moved = (
		given: {
			readonly tool?: SetupBiome;
			readonly scripts?: false;
			readonly install?: string;
			readonly missing?: string;
		} = {},
	) =>
		Effect.gen(function* () {
			const old = yield* stageBinary("biome", biomeVersionScript("2.6.9"));
			const next = yield* stageBinary("biome", biomeVersionScript("2.6.11"));
			const calls: Array<ProvisionFileCall> = [];
			const run = yield* runUpdatePlan({
				files: {
					"packages/a/package.json": member({ "@biomejs/biome": "^2.6.9", thing: "^1.0.0" }),
					"biome.json": biomeConfig("2.6.9"),
				},
				operation: {
					versions: { biome: "2.6.11" },
					...(given.scripts === false ? {} : { after: ["one"] }),
				},
				registry: seed({
					thing: { versions: ["1.0.0", "2.0.0"] },
					"@biomejs/biome": { versions: ["2.6.9", "2.6.11"] },
				}),
				pnpm: {
					...(given.install === undefined ? {} : { install: given.install }),
					scripts: { one: "biome --version > ran.txt" },
				},
				biome: {
					tool: given.tool ?? fromConfig,
					files: {
						calls,
						answer: (options) =>
							options.version === given.missing
								? new ToolInstallerError({ reason: "downloadFailed", subject: "biome" })
								: options.version === "2.6.9"
									? old
									: next,
					},
				},
				dispatched: true,
			});
			assert.isTrue(Exit.isSuccess(run.exit), why(run.exit));
			return { run, installed: calls.map((call) => call.version) };
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

	it.live("is the one the update left", () =>
		Effect.gen(function* () {
			const { run, installed } = yield* moved();
			assert.include(run.contentOf("biome.json") as string, "/2.6.11/");
			assert.deepStrictEqual(installed, ["2.6.9", "2.6.11"]);
			assert.strictEqual(run.contentOf("ran.txt"), "Version: 2.6.11\n");
			assert.isUndefined(run.report?.notes);
		}),
	);

	it.live("is the old one, with a note, when the new one cannot be installed", () =>
		Effect.gen(function* () {
			const { run } = yield* moved({ missing: "2.6.11" });
			assert.strictEqual(run.stepNamed("after", "one")?.conclusion, "success");
			assert.strictEqual(run.contentOf("ran.txt"), "Version: 2.6.9\n");
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.deepStrictEqual(run.report?.notes, [
				"The after scripts ran with Biome 2.6.9, because Biome 2.6.11, which the repository now states, could not be installed.",
			]);
			assert.isTrue(run.lines.some((line) => String(line.message).includes("Cannot install biome 2.6.11")));
		}),
	);

	it.live("is the old one, with a note, when the version can no longer be read", () =>
		Effect.gen(function* () {
			const { run, installed } = yield* moved({
				install: `${writes("pnpm-lock.yaml", lockWith("6.0.0"))}; /bin/rm biome.json`,
			});
			assert.deepStrictEqual(installed, ["2.6.9"]);
			assert.strictEqual(run.contentOf("ran.txt"), "Version: 2.6.9\n");
			assert.deepStrictEqual(run.report?.notes, [
				"The after scripts ran with Biome 2.6.9, because no version could be read from the repository's Biome configuration.",
			]);
		}),
	);

	it.live("is the one the plan named, whatever the repository now states", () =>
		Effect.gen(function* () {
			const { run, installed } = yield* moved({ tool: new SetupBiomeVersion({ kind: "biome", version: "2.6.9" }) });
			assert.deepStrictEqual(installed, ["2.6.9"]);
			assert.strictEqual(run.contentOf("ran.txt"), "Version: 2.6.9\n");
			assert.isUndefined(run.report?.notes);
		}),
	);

	it.live("is not looked for when no script runs", () =>
		Effect.gen(function* () {
			const { run, installed } = yield* moved({ scripts: false });
			assert.include(run.contentOf("biome.json") as string, "/2.6.11/");
			assert.deepStrictEqual(installed, ["2.6.9"]);
		}),
	);
});

/** A lockfile of the fixture repository: its member has `thing` 2.0.0, which asks for `dependency` in `range`. */
const lockAsking = (range: string | undefined, dependency = "react"): string =>
	[
		"lockfileVersion: '9.0'",
		"",
		"importers:",
		"",
		"  .: {}",
		"",
		"  packages/a:",
		"    dependencies:",
		"      thing:",
		"        specifier: ^2.0.0",
		"        version: 2.0.0",
		"",
		"packages:",
		"",
		"  thing@2.0.0:",
		"    resolution: {integrity: sha512-AAAA}",
		...(range === undefined ? [] : ["    peerDependencies:", `      ${dependency}: '${range}'`]),
		"",
		"snapshots:",
		"",
		"  thing@2.0.0: {}",
		"",
	].join("\n");

/** The lockfile the repository is committed with in these cases, which a reading takes whole. */
const WHOLE = { "pnpm-lock.yaml": lockAsking(undefined) };

const NOT_COMPARED = "Peers: not compared, so an unmet peer the update added is not known.";
const CLEAN = "Peers: the update added no unmet required peer.";

const said = (run: { readonly lines: ReadonlyArray<{ readonly message: string }> }, message: string): boolean =>
	run.lines.some((line) => line.message === message);

describe("the peers of an update", () => {
	it.live("names the unmet peer the install left, in the report, the log and the summary", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: WHOLE,
				pnpm: { install: writes("pnpm-lock.yaml", lockAsking("^18.0.0")) },
			});
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.deepStrictEqual(run.report?.peers, {
				checked: true,
				added: [{ importer: "packages/a", dependency: "react", wanted: "^18.0.0" }],
			});
			const line = "Peers: the update added 1 unmet required peer: react ^18.0.0 in packages/a (found none)";
			assert.isTrue(said(run, line));
			assert.include(run.outputs.summaries.join("\n"), "peer: `react` `^18.0.0` in `packages/a` (found none)");
			Schema.decodeUnknownSync(RunResult)(JSON.parse(JSON.stringify(run.result)), { onExcessProperty: "error" });
		}),
	);

	it.live("counts what the report cannot hold, and the step still passes", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: WHOLE,
				pnpm: { install: writes("pnpm-lock.yaml", lockAsking("^18.0.0", "réact")) },
			});
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.deepStrictEqual(run.report?.peers, { checked: true, added: [] });
			assert.deepStrictEqual(run.report?.omitted, { moves: 0, held: 0, peers: 1 });
			assert.isTrue(said(run, "Peers: the update added 1 unmet required peer: 1 not listed"));
		}),
	);

	it.live("says none was added where nothing moved, having read once", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: { "packages/a/package.json": member({ thing: "^2.0.0" }), ...WHOLE },
			});
			assert.deepStrictEqual(run.report?.peers, { checked: true, added: [] });
			assert.isTrue(said(run, CLEAN));
		}),
	);

	it.live("says it did not compare where nothing moved and the one reading was not whole", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({ files: { "packages/a/package.json": member({ thing: "^2.0.0" }) } });
			assert.deepStrictEqual(run.report?.peers, { checked: false, added: [] });
			const warnings = run.lines.filter((line) => line.message.startsWith("The peers "));
			assert.strictEqual(warnings.length, 1);
			assert.isTrue(said(run, NOT_COMPARED));
		}),
	);

	it.live("does not compare after a failed install", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: WHOLE,
				pnpm: { install: `${writes("pnpm-lock.yaml", lockAsking(undefined))}; exit 1` },
				dispatched: true,
			});
			assert.strictEqual(run.stepNamed("install")?.conclusion, "failure");
			assert.deepStrictEqual(run.report?.peers, { checked: false, added: [] });
		}),
	);

	/** The workspace file, with a rule that lets `react` be missing where `ruled`. */
	const workspaceFile = (ruled: boolean): string =>
		`packages:\n  - packages/*\n${ruled ? "peerDependencyRules:\n  ignoreMissing:\n    - react\n" : ""}`;
	const ADDED = [{ importer: "packages/a", dependency: "react", wanted: "^18.0.0" }];

	it.live("names the unmet peer an after script left", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: WHOLE,
				operation: { after: ["one"] },
				pnpm: {
					install: writes("pnpm-lock.yaml", lockAsking(undefined)),
					scripts: { one: writes("pnpm-lock.yaml", lockAsking("^18.0.0")) },
				},
			});
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.deepStrictEqual(run.report?.peers, { checked: true, added: ADDED });
		}),
	);

	it.live("names the peer whose rule an after script removed", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: { "pnpm-lock.yaml": lockAsking("^18.0.0"), "pnpm-workspace.yaml": workspaceFile(true) },
				operation: { after: ["one"] },
				pnpm: {
					install: writes("pnpm-lock.yaml", lockAsking("^18.0.0")),
					scripts: { one: writes("pnpm-workspace.yaml", workspaceFile(false)) },
				},
			});
			assert.deepStrictEqual(run.report?.peers, { checked: true, added: ADDED });
		}),
	);

	it.live("does not compare where what is uploaded was collected before the scripts", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan({
				files: WHOLE,
				operation: { after: ["one"] },
				pnpm: {
					install: writes("pnpm-lock.yaml", lockAsking(undefined)),
					scripts: {
						one: `${writes("pnpm-lock.yaml", lockAsking("^18.0.0"))}; printf 'x' > run.sh; /bin/chmod +x run.sh`,
					},
				},
				dispatched: true,
			});
			assert.strictEqual(run.stepNamed("after", "one")?.conclusion, "failure");
			assert.strictEqual(run.stepNamed("collect")?.conclusion, "success");
			assert.deepStrictEqual(run.report?.peers, { checked: false, added: [] });
			assert.isTrue(said(run, NOT_COMPARED));
		}),
	);

	it.live("passes an update whose peers could not be read", () =>
		Effect.gen(function* () {
			const run = yield* runUpdatePlan();
			assert.strictEqual(run.operation?.conclusion, "success");
			assert.strictEqual(run.result.conclusion, "success");
			assert.deepStrictEqual(run.report?.peers, { checked: false, added: [] });
		}),
	);
});
