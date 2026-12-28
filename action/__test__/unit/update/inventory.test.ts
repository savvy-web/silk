import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { readInventory } from "../../../src/update/inventory.js";
import type { Hooks } from "../../utils/update.js";
import { repository } from "../../utils/update.js";
import { EFFECTED, OKFIT, SILK, SINGLE } from "../../utils/update-fixtures.js";

const read = (files: Readonly<Record<string, string>>, hooks?: Hooks, env: Record<string, string> = {}) =>
	readInventory("/repo", { env: { HOME: "/home", ...env }, platform: "linux" }).pipe(
		Effect.provide(repository(files, hooks)),
	);

const workspace = (yaml: string) => ({ "/repo/package.json": '{ "name": "r" }\n', "/repo/pnpm-workspace.yaml": yaml });

describe("readInventory", () => {
	it.effect("reads the versions, the manifests and the config dependencies", () =>
		Effect.gen(function* () {
			const found = yield* read(OKFIT);
			assert.deepStrictEqual(
				found.runtimes.map((entry) => [entry.name, entry.specifier, entry.path]),
				[
					["node", "26.15.0", ["devEngines", "runtime", 0, "version"]],
					["bun", "1.4.2", ["devEngines", "runtime", 1, "version"]],
				],
			);
			assert.deepStrictEqual(found.pnpm, [
				{ field: "devEngines", specifier: "12.31.0", path: ["devEngines", "packageManager", "version"] },
			]);
			assert.deepStrictEqual(
				found.manifests.map((manifest) => manifest.file),
				["package.json", "packages/plugin/package.json"],
			);
			assert.deepStrictEqual(found.configDependencies, [
				{ name: "@savvy-web/pnpm-plugin-silk", specifier: "6.2.0" },
				{ name: "@tsdoctor/pnpm-plugin-tsdoctor", specifier: "0.2.21" },
			]);
			assert.isFalse(found.hasChangesets);
		}),
	);

	it.effect("reads a single runtime, a packageManager field, the catalog's Biome and the lockfile's Silk", () =>
		Effect.gen(function* () {
			const found = yield* read(EFFECTED);
			assert.deepStrictEqual(
				found.runtimes.map((entry) => entry.path),
				[["devEngines", "runtime", "version"]],
			);
			assert.deepStrictEqual(
				found.pnpm.map((entry) => [entry.field, entry.specifier]),
				[
					["devEngines", "^12.31.0+sha512.0123456789abcdef"],
					["packageManager", "12.31.0+sha512.0123456789abcdef"],
				],
			);
			assert.strictEqual(found.catalogBiome, "2.6.11");
			assert.strictEqual(found.silkVersion, "6.0.5");
		}),
	);

	it.effect("takes Silk from the repository's own package", () =>
		Effect.gen(function* () {
			const found = yield* read({ ...SILK, "/repo/.changeset/config.json": "{}" });
			assert.strictEqual(found.silkVersion, "6.0.5");
			assert.strictEqual(found.catalogBiome, "2.6.11");
			assert.isTrue(found.hasChangesets);
		}),
	);

	it.effect("reads a repository with no workspace file as one manifest, the lockfile's Biome and Silk included", () =>
		Effect.gen(function* () {
			const found = yield* read(SINGLE, "broken");
			assert.deepStrictEqual(
				found.manifests.map((manifest) => [manifest.file, manifest.dependencies.map((entry) => entry.name)]),
				[["package.json", ["@savvy-web/silk", "ini"]]],
			);
			assert.strictEqual(found.runtimes.length, 1);
			assert.strictEqual(found.pnpm.length, 1);
			assert.strictEqual(found.catalogBiome, "2.6.11");
			assert.strictEqual(found.silkVersion, "6.0.5");
			assert.strictEqual(found.releaseAge.minutes, 1440);
			assert.deepStrictEqual(found.unknown, []);
		}),
	);

	it.effect("reads the age from the environment and the global config, and the missing-time setting", () =>
		Effect.gen(function* () {
			const env = yield* read(SINGLE, {}, { pnpm_config_minimum_release_age: "90" });
			const global = yield* read({
				...SINGLE,
				"/home/.config/pnpm/config.yaml": "minimumReleaseAge: 30\n",
			});
			const strict = yield* read(workspace("minimumReleaseAgeIgnoreMissingTime: false\n"));
			assert.strictEqual(env.releaseAge.minutes, 90);
			assert.strictEqual(global.releaseAge.minutes, 30);
			assert.isFalse(strict.releaseAge.ignoreMissingTime);
		}),
	);

	it.effect("holds pnpm's own default age when nothing sets one, and keeps a set zero", () =>
		Effect.gen(function* () {
			const unset = yield* read(workspace("packages: []\n"));
			const zero = yield* read(workspace("minimumReleaseAge: 0\n"));
			const set = yield* read(workspace("minimumReleaseAge: 60\nminimumReleaseAgeExclude:\n  - a@1.0.0\n"));
			assert.strictEqual(unset.releaseAge.minutes, 1440);
			assert.strictEqual(zero.releaseAge.minutes, 0);
			assert.deepStrictEqual(set.releaseAge, { minutes: 60, exclude: ["a@1.0.0"], ignoreMissingTime: true });
		}),
	);

	it.effect("takes the age and the excludes a config dependency's hook sets", () =>
		Effect.gen(function* () {
			const found = yield* read(SILK, { ageMinutes: 4320, exclude: ["hooked"] });
			assert.strictEqual(found.releaseAge.minutes, 4320);
			assert.includeMembers([...found.releaseAge.exclude], ["hooked", "pnpm", "@savvy-web/*"]);
			assert.deepStrictEqual(found.unknown, []);
		}),
	);

	it.effect("says so when the hooks cannot be replayed, and reads the rest", () =>
		Effect.gen(function* () {
			const found = yield* read(EFFECTED, "broken");
			assert.deepStrictEqual(
				found.unknown.map((entry) => entry.part),
				["config-dependency-hooks"],
			);
			assert.strictEqual(found.releaseAge.minutes, 1440);
			assert.strictEqual(found.catalogBiome, "2.6.11");
		}),
	);

	it.effect("reads the registry and the token of each scope from the repository's npm settings", () =>
		Effect.gen(function* () {
			const found = yield* read({
				...SILK,
				"/repo/.npmrc": "@acme:registry=https://npm.example.test/\n//npm.example.test/:_authToken=abc\n",
			});
			const npm = Result.getOrThrow(found.npm);
			assert.strictEqual(npm.targetFor("@acme/a").registry, "https://npm.example.test/");
			assert.strictEqual(npm.targetFor("@acme/a").credential?.kind, "token");
			assert.isUndefined(npm.targetFor("other").credential);
		}),
	);

	it.effect("fails on a workspace file or a manifest it cannot parse", () =>
		Effect.gen(function* () {
			const yaml = yield* Effect.flip(read(workspace("a: [\n")));
			const json = yield* Effect.flip(read({ "/repo/package.json": "{" }));
			assert.deepStrictEqual([yaml.reason, json.reason], ["workspace", "manifests"]);
		}),
	);

	it.effect("fails when pnpm's settings cannot be read", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(read({ ...SILK, "/home/.config/pnpm/config.yaml": "a: [\n" }));
			assert.strictEqual(error.reason, "settings");
		}),
	);

	it.effect("keeps the failure of the npm settings for the registry reads to hold on", () =>
		Effect.gen(function* () {
			const found = yield* read({ ...SILK, "/repo/.npmrc/a-directory": "" });
			assert.isTrue(Result.isFailure(found.npm));
			assert.deepStrictEqual(
				found.unknown.map((entry) => entry.part),
				["npm-settings"],
			);
		}),
	);
});
