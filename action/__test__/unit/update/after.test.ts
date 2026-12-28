import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Stdio } from "effect";
import { runAfter } from "../../../src/update/after.js";
import type { Toolchain } from "../../../src/update/toolchain.js";

const layers = Layer.mergeAll(NodeServices.layer, Stdio.layerTest({}));

/** A workspace with `manifest` and a `pnpm` that records each call and runs `script` for it. */
const arrange = (manifest: unknown, script: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-update-after-" });
		writeFileSync(`${root}/package.json`, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
		writeFileSync(
			`${root}/pnpm`,
			["#!/bin/sh", `printf '%s\\n' "$*" >> '${root}/calls'`, `/usr/bin/env > '${root}/env'`, script].join("\n"),
		);
		chmodSync(`${root}/pnpm`, 0o755);
		const toolchain: Toolchain = {
			manager: { name: "pnpm", version: "12.31.0", binDir: Option.some(root), verified: false },
			runtimes: [],
			pathPrepends: [root],
		};
		return {
			root,
			params: {
				root,
				toolchain,
				platform: "linux" as const,
				tempDirectory: root,
				environment: { PATH: "/usr/bin:/bin", HOME: root, ACTIONS_RUNTIME_TOKEN: "runtime-token-value" },
				variables: { TURBO_TEAM: "silk" },
				secrets: [] as ReadonlyArray<string>,
			},
			calls: () => (existsSync(`${root}/calls`) ? readFileSync(`${root}/calls`, "utf8").trim().split("\n") : []),
		};
	});

const MANIFEST = { name: "root", scripts: { build: "x", "lint:fix": "y" } };

describe("runAfter", () => {
	it.live("runs a script by name, in the install's environment, and answers how it ended", () =>
		Effect.gen(function* () {
			const given = yield* arrange(MANIFEST, 'if [ "$2" = build ]; then echo broke; exit 2; fi; echo fine');
			const steps = [
				yield* runAfter({ ...given.params, script: "build" }),
				yield* runAfter({ ...given.params, script: "lint:fix" }),
			];
			assert.deepStrictEqual(given.calls(), ["run build", "run lint:fix"]);
			assert.deepStrictEqual(
				steps.map((step) => [step.step, step.script, step.conclusion, step.exitCode]),
				[
					["after", "build", "failure", 2],
					["after", "lint:fix", "success", 0],
				],
			);
			assert.include(steps[0]?.output as string, "broke");
			assert.isUndefined(steps[1]?.output);
			const env = readFileSync(`${given.root}/env`, "utf8");
			assert.include(env, "HUSKY=0");
			assert.include(env, "TURBO_TEAM=silk");
			assert.include(env, "pnpm_config_pm_on_fail=error");
			assert.notInclude(env, "ACTIONS_RUNTIME_TOKEN");
		}).pipe(Effect.scoped, Effect.provide(layers)),
	);

	it.live("fails a script the root package.json does not have, and runs nothing for it", () =>
		Effect.gen(function* () {
			const given = yield* arrange(MANIFEST, "exit 0");
			const steps = yield* Effect.forEach(["absent", "toString", "build"], (script) =>
				runAfter({ ...given.params, script }),
			);
			assert.deepStrictEqual(given.calls(), ["run build"]);
			assert.deepStrictEqual(
				steps.map((step) => step.conclusion),
				["failure", "failure", "success"],
			);
			assert.strictEqual(steps[0]?.output, 'package.json has no script "absent"');
			assert.isUndefined(steps[0]?.exitCode);
		}).pipe(Effect.scoped, Effect.provide(layers)),
	);

	it.live("fails the step, saying why, when package.json cannot be read", () =>
		Effect.gen(function* () {
			const given = yield* arrange("{ not json", "exit 0");
			const step = yield* runAfter({ ...given.params, script: "build" });
			assert.strictEqual(step.conclusion, "failure");
			assert.isDefined(step.output);
			assert.deepStrictEqual(given.calls(), []);
		}).pipe(Effect.scoped, Effect.provide(layers)),
	);

	it.live("ends a script past its time as timed_out", () =>
		Effect.gen(function* () {
			const given = yield* arrange(MANIFEST, 'if [ "$2" = build ]; then exec /bin/sleep 30; fi');
			const step = yield* runAfter({ ...given.params, script: "build", timeoutSeconds: 1 });
			assert.strictEqual(step.conclusion, "timed_out");
		}).pipe(Effect.scoped, Effect.provide(layers)),
	);
});
