/**
 * `savvy init` and `savvy check` in a repository that gets Biome through a config dependency: the version is in no file
 * of the repository, only in what the dependency's pnpmfile serves. The whole command runs, so the layer the CLI wires
 * is the one under test.
 *
 * `SAVVY_E2E_BIN` points the suite at another bin, such as the built package's.
 *
 * @module-tag e2e
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { CliTest } from "@effected/cli-kit/testing";
import { Effect } from "effect";

const BIN = process.env.SAVVY_E2E_BIN ?? resolve(import.meta.dirname, "..", "..", "src", "bin.ts");

const OLD = "https://biomejs.dev/schemas/2.3.0/schema.json";
const NEW = "https://biomejs.dev/schemas/2.6.11/schema.json";

const repositoryFiles: Readonly<Record<string, string>> = {
	"package.json": '{ "name": "scratch", "version": "0.0.0", "private": true }\n',
	"pnpm-workspace.yaml": "packages:\n  - .\nconfigDependencies:\n  scratch-config: 1.0.0+sha512-c2NyYXRjaA==\n",
	"biome.json": `{ "$schema": "${OLD}" }\n`,
};

/** The config dependency as pnpm installs it, serving Biome from a `lint` catalog. */
const installedDependency: Readonly<Record<string, string>> = {
	"node_modules/.pnpm-config/scratch-config/package.json": '{ "name": "scratch-config", "version": "1.0.0" }\n',
	"node_modules/.pnpm-config/scratch-config/pnpmfile.cjs": `module.exports = {
	hooks: {
		updateConfig: (config) => ({
			...config,
			catalogs: { ...config.catalogs, lint: { "@biomejs/biome": "2.6.11" } },
		}),
	},
};
`,
};

/** A git repository holding `files`, and how to run `savvy` in it. */
const repository = (files: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const sandbox = yield* CliTest.sandbox({ path: process.env.PATH ?? "" });
		const root = join(sandbox.root, "repository");
		for (const [file, content] of Object.entries(files)) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), content);
		}
		const git = (...command: ReadonlyArray<string>) =>
			execFileSync("git", ["-C", root, ...command], { stdio: "ignore" });
		git("init");
		git("remote", "add", "origin", "https://github.com/savvy-web/example.git");
		return {
			savvy: (...args: ReadonlyArray<string>) =>
				CliTest.run(BIN, args, { sandbox, cwd: root, execPath: process.execPath, env: { FORCE_COLOR: "0" } }),
			schema: () => (JSON.parse(readFileSync(join(root, "biome.json"), "utf8")) as { $schema: string }).$schema,
		};
	});

describe("a Biome version served by a config dependency", () => {
	it.effect(
		"is what init writes and what check then compares against",
		() =>
			Effect.gen(function* () {
				const { savvy, schema } = yield* repository({ ...repositoryFiles, ...installedDependency });

				const init = yield* savvy("init");
				expect(init.exitCode, init.stderr).toBe(0);
				expect(schema()).toBe(NEW);

				const check = yield* savvy("check");
				expect(check.stdout).toContain("biome.json: biome $schema up-to-date");
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
		{ timeout: 120_000 },
	);

	it.effect(
		"is left alone, with one line saying why, when the dependency is not installed",
		() =>
			Effect.gen(function* () {
				const { savvy, schema } = yield* repository(repositoryFiles);

				const init = yield* savvy("init");
				expect(init.exitCode, init.stderr).toBe(0);
				expect(schema()).toBe(OLD);
				expect(init.stdout).toContain(
					'⚠ Left every biome $schema alone: the config dependency scratch-config is not installed (run "pnpm install")\n',
				);

				const check = yield* savvy("check");
				expect(check.stdout).toContain(
					'biome $schema not checked: the config dependency scratch-config is not installed (run "pnpm install")\n',
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
		{ timeout: 120_000 },
	);
});
