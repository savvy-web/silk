import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { PackageManagerInstallerError } from "@effected/github-actions";
import { UpdateMove } from "@savvy-web/sdk/plan";
import { Effect, Fiber, FileSystem, Layer, Option, Stdio } from "effect";
import { TestClock } from "effect/testing";
import { runInstall } from "../../../src/update/install.js";
import type { Toolchain } from "../../../src/update/toolchain.js";
import type { LogLine } from "../../utils/doubles.js";
import { captureLogger } from "../../utils/doubles.js";
import { recordingManagerInstaller } from "../../utils/package-manager.js";
import { checksumClient, recordingInstaller } from "../../utils/runtimes.js";

const OLD_LOCK = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n\nimporters:\n\n  .: {}\n";
/** What pnpm 12.31.0 leaves when resolution fails after it installed the config dependencies: the preamble alone. */
const PREAMBLE =
	"---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies:\n      a:\n        specifier: 1.1.0\n        version: 1.1.0\n\n---\n";
const FINISHED = `${PREAMBLE}lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n\nimporters:\n\n  .: {}\n`;

const WORKSPACE = "packages:\n  - packages/*\nminimumReleaseAgeExclude:\n  - kept@1.0.0\n";

const layers = (lines: Array<LogLine> = []) =>
	Layer.mergeAll(
		recordingInstaller([], () => {
			throw new Error("no runtime was expected");
		}),
		recordingManagerInstaller(
			[],
			() => new PackageManagerInstallerError({ reason: "downloadFailed", name: "pnpm", version: "12.31.0" }),
		),
		checksumClient().layer,
		Stdio.layerTest({}),
		captureLogger(lines),
	).pipe(Layer.provideMerge(NodeServices.layer));

/**
 * A workspace with a committed lockfile and a `pnpm` that records each call and runs `install` for an install.
 * `pm clean --lockfile` removes the lockfile, as pnpm does.
 */
const CLEAN = "/bin/rm -f pnpm-lock.yaml; exit 0";

const arrange = (install: string, lockfile: string | null = OLD_LOCK, clean: string = CLEAN) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-update-install-" });
		const workspace = `${root}/repo`;
		const binDir = `${root}/bin`;
		yield* fs.makeDirectory(workspace);
		yield* fs.makeDirectory(binDir);
		if (lockfile !== null) writeFileSync(`${workspace}/pnpm-lock.yaml`, lockfile);
		writeFileSync(`${workspace}/pnpm-workspace.yaml`, WORKSPACE);
		writeFileSync(
			`${binDir}/pnpm`,
			[
				"#!/bin/sh",
				`printf '%s\\n' "$*" >> '${root}/calls'`,
				`/usr/bin/env > '${root}/env'`,
				`if [ "$1 $2" = "pm clean" ]; then ${clean}; fi`,
				`attempt=$(/usr/bin/grep -c '^install' '${root}/calls')`,
				install,
			].join("\n"),
		);
		chmodSync(`${binDir}/pnpm`, 0o755);
		const toolchain: Toolchain = {
			manager: { name: "pnpm", version: "12.31.0", binDir: Option.some(binDir), verified: false },
			runtimes: [],
			pathPrepends: [binDir],
		};
		return {
			root,
			toolchain,
			workspace,
			params: {
				changed: ["package.json"],
				moves: [] as ReadonlyArray<UpdateMove>,
				current: toolchain,
				host: { platform: "linux", arch: "x64" } as const,
				workspace,
				tempDirectory: root,
				environment: { PATH: "/usr/bin:/bin", HOME: root, ACTIONS_RUNTIME_TOKEN: "runtime-token-value" },
				turboEnvironment: { TURBO_TEAM: "silk" },
				store: `${root}/store`,
				secrets: ["a-secret-value"],
			},
			calls: () => (existsSync(`${root}/calls`) ? readFileSync(`${root}/calls`, "utf8").trim().split("\n") : []),
			lockfile: () =>
				existsSync(`${workspace}/pnpm-lock.yaml`) ? readFileSync(`${workspace}/pnpm-lock.yaml`, "utf8") : undefined,
		};
	});

const NO_MATCH = "echo 'Error: ERR_PNPM_NO_MATCHING_VERSION'; exit 1";

/** Waits, on the real clock, until `ready`. */
const until = (ready: () => boolean) =>
	TestClock.withLive(
		Effect.gen(function* () {
			for (let tries = 0; tries < 200 && !ready(); tries += 1) yield* Effect.sleep("25 millis");
			assert.isTrue(ready(), "the awaited state never came");
		}),
	);

describe("runInstall", () => {
	it.effect("cleans the lockfile with pnpm's own command and installs without a frozen lockfile", () =>
		Effect.gen(function* () {
			const given = yield* arrange("echo a-secret-value; exit 0");
			const result = yield* runInstall(given.params);
			assert.deepStrictEqual(given.calls(), ["pm clean --lockfile", "install --no-frozen-lockfile"]);
			assert.strictEqual(result.step.step, "install");
			assert.strictEqual(result.step.conclusion, "success");
			assert.strictEqual(result.step.exitCode, 0);
			assert.isUndefined(result.step.output);
			assert.isUndefined(result.exclusionsAdded);
			assert.strictEqual(result.toolchain, given.toolchain);
			const env = readFileSync(`${given.root}/env`, "utf8");
			assert.include(env, "pnpm_config_pm_on_fail=error");
			assert.include(env, "HUSKY=0");
			assert.include(env, "TURBO_TEAM=silk");
			assert.include(env, `pnpm_config_store_dir=${given.root}/store`);
			assert.notInclude(env, "ACTIONS_RUNTIME_TOKEN");
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	it.effect("is skipped when no file changed", () =>
		Effect.gen(function* () {
			const given = yield* arrange("exit 1");
			const result = yield* runInstall({ ...given.params, changed: [] });
			assert.strictEqual(result.step.conclusion, "skipped");
			assert.deepStrictEqual(given.calls(), []);
			assert.strictEqual(given.lockfile(), OLD_LOCK);
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	it.effect("tries once more, three minutes later, when a version is not on the registry", () => {
		const lines: Array<LogLine> = [];
		return Effect.gen(function* () {
			const given = yield* arrange(`if [ "$attempt" = 1 ]; then ${NO_MATCH}; fi; exit 0`);
			const fiber = yield* Effect.forkChild(runInstall(given.params));
			yield* until(() => lines.some((line) => line.message.includes("in 3 minutes")));
			yield* TestClock.adjust("179 seconds");
			yield* TestClock.withLive(Effect.sleep("100 millis"));
			assert.lengthOf(given.calls(), 2);
			yield* TestClock.adjust("1 second");
			const result = yield* Fiber.join(fiber);
			assert.deepStrictEqual(given.calls(), [
				"pm clean --lockfile",
				"install --no-frozen-lockfile",
				"install --no-frozen-lockfile",
			]);
			assert.strictEqual(result.step.conclusion, "success");
		}).pipe(Effect.scoped, Effect.provide(layers(lines)));
	});

	it.effect("does not try a third time, and puts the lockfile back", () => {
		const lines: Array<LogLine> = [];
		return Effect.gen(function* () {
			const given = yield* arrange(`echo --- > pnpm-lock.yaml; ${NO_MATCH}`);
			const fiber = yield* Effect.forkChild(runInstall(given.params));
			yield* until(() => lines.some((line) => line.message.includes("in 3 minutes")));
			yield* TestClock.adjust("3 minutes");
			const result = yield* Fiber.join(fiber);
			assert.lengthOf(given.calls(), 3);
			assert.strictEqual(result.step.conclusion, "failure");
			assert.strictEqual(result.step.exitCode, 1);
			assert.include(result.step.output as string, "ERR_PNPM_NO_MATCHING_VERSION");
			assert.strictEqual(given.lockfile(), OLD_LOCK);
		}).pipe(Effect.scoped, Effect.provide(layers(lines)));
	});

	const bad = (cause: string) =>
		`echo 'Error: ERR_PNPM_BAD_CONFIG_DEP'; echo ''; echo '  x Failed to resolve config dependency @x/plugin@1.1.0: ${cause}'; exit 1`;

	it.effect("tries once more when a config dependency's version is not on the registry", () => {
		const lines: Array<LogLine> = [];
		return Effect.gen(function* () {
			const given = yield* arrange(
				`if [ "$attempt" = 1 ]; then ${bad("No matching version found for @x/plugin@1.1.0")}; fi; exit 0`,
			);
			const fiber = yield* Effect.forkChild(runInstall(given.params));
			yield* until(() => lines.some((line) => line.message.includes("in 3 minutes")));
			yield* TestClock.adjust("3 minutes");
			const result = yield* Fiber.join(fiber);
			assert.lengthOf(given.calls(), 3);
			assert.strictEqual(result.step.conclusion, "success");
		}).pipe(Effect.scoped, Effect.provide(layers(lines)));
	});

	it.effect("does not retry a config dependency that failed for another reason", () =>
		Effect.gen(function* () {
			const given = yield* arrange(bad("its integrity differs from the one the lockfile records"));
			const result = yield* runInstall(given.params);
			assert.lengthOf(given.calls(), 2);
			assert.strictEqual(result.step.conclusion, "failure");
			assert.include(result.step.output as string, "ERR_PNPM_BAD_CONFIG_DEP");
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	it.effect("installs nothing when the clean fails", () =>
		Effect.gen(function* () {
			const given = yield* arrange("exit 0", OLD_LOCK, "exit 4");
			const result = yield* runInstall(given.params);
			assert.deepStrictEqual(given.calls(), ["pm clean --lockfile"]);
			assert.strictEqual(result.step.conclusion, "failure");
			assert.strictEqual(result.step.exitCode, 4);
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	it.effect("names at most 100 of the exclusions pnpm added", () =>
		Effect.gen(function* () {
			const given = yield* arrange(
				"i=0; while [ $i -lt 101 ]; do printf '  - added%s@1.0.0\\n' $i >> pnpm-workspace.yaml; i=$((i+1)); done; exit 0",
			);
			const result = yield* runInstall(given.params);
			assert.lengthOf(result.exclusionsAdded ?? [], 100);
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	it.effect("does not retry any other failure", () =>
		Effect.gen(function* () {
			const given = yield* arrange("echo 'ERR_PNPM_NO_MATURE_MATCHING_VERSION a-secret-value' >&2; exit 1");
			const result = yield* runInstall(given.params);
			assert.lengthOf(given.calls(), 2);
			assert.strictEqual(result.step.conclusion, "failure");
			assert.include(result.step.output as string, "ERR_PNPM_NO_MATURE_MATCHING_VERSION ***");
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	for (const [name, left, before, after] of [
		["puts the old lockfile back over a preamble alone", PREAMBLE, OLD_LOCK, OLD_LOCK],
		["puts the old lockfile back when pnpm left none", undefined, OLD_LOCK, OLD_LOCK],
		["keeps a lockfile pnpm finished", FINISHED, OLD_LOCK, FINISHED],
		["leaves none where there was none", PREAMBLE, null, undefined],
	] as const) {
		it.effect(`a failed install ${name}`, () =>
			Effect.gen(function* () {
				const given = yield* arrange(left === undefined ? "exit 7" : `/bin/cat left > pnpm-lock.yaml; exit 7`, before);
				if (left !== undefined) writeFileSync(`${given.workspace}/left`, left);
				const result = yield* runInstall(given.params);
				assert.strictEqual(result.step.conclusion, "failure");
				assert.strictEqual(given.lockfile(), after);
			}).pipe(Effect.scoped, Effect.provide(layers())),
		);
	}

	it.effect("reports what pnpm added to minimumReleaseAgeExclude", () =>
		Effect.gen(function* () {
			const given = yield* arrange("printf '  - added@2.0.0\\n' >> pnpm-workspace.yaml; exit 0");
			const result = yield* runInstall(given.params);
			assert.deepStrictEqual(result.exclusionsAdded, ["added@2.0.0"]);
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	it.effect("ends an install past its time as timed_out and puts the lockfile back", () =>
		Effect.gen(function* () {
			const given = yield* arrange("echo resolving; exec /bin/sleep 30");
			const result = yield* TestClock.withLive(runInstall({ ...given.params, timeoutSeconds: 1 }));
			assert.strictEqual(result.step.conclusion, "timed_out");
			assert.include(result.step.output as string, "resolving");
			assert.strictEqual(given.lockfile(), OLD_LOCK);
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);

	it.effect("fails, with nothing run and the lockfile untouched, when the new pnpm cannot be installed", () =>
		Effect.gen(function* () {
			const given = yield* arrange("exit 0");
			const result = yield* runInstall({
				...given.params,
				moves: [new UpdateMove({ kind: "package-manager", name: "pnpm", from: "12.31.0", to: "12.32.0" })],
			});
			assert.strictEqual(result.step.conclusion, "failure");
			assert.include(result.step.output as string, "Cannot install pnpm 12.32.0");
			assert.deepStrictEqual(given.calls(), []);
			assert.strictEqual(given.lockfile(), OLD_LOCK);
			assert.strictEqual(result.toolchain, given.toolchain);
		}).pipe(Effect.scoped, Effect.provide(layers())),
	);
});
