/**
 * `savvy init` against the recorded repositories of `@savvy-web/sdk/renovate`: each fixture is one repository before the
 * command and after it, as the CLI wrote it when it still held its own copy of the files. The whole command runs, over a
 * real git repository with a GitHub origin, and every byte of every file is compared.
 *
 * The copies under `fixtures/init/` are the SDK's, unchanged. The one adaptation is made here: those recordings were
 * made by a CLI with a built-in Biome version, and this one reads it from a workspace catalog, so the fixtures whose
 * output moves a `$schema` are given a catalog with that version ({@link CATALOG}).
 *
 * @module-tag e2e
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { CliTest } from "@effected/cli-kit/testing";
import { Effect } from "effect";

const BIN = resolve(import.meta.dirname, "..", "..", "src", "bin.ts");
const FIXTURES = join(import.meta.dirname, "fixtures", "init");

interface Fixture {
	readonly args: ReadonlyArray<string>;
	readonly input: Readonly<Record<string, string>>;
	readonly output: Readonly<Record<string, string>>;
}

const WORKSPACE_FILE = "pnpm-workspace.yaml";
const CATALOG = 'catalog:\n  "@biomejs/biome": 2.6.11\n';

/** A fixture, with the catalog added to the ones whose output names a Biome version. */
const fixture = (name: string): Fixture => {
	const recorded = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Fixture;
	if (!Object.keys(recorded.input).some((file) => /(^|\/)biome\.jsonc?$/.test(file))) return recorded;
	const workspace = `${recorded.input[WORKSPACE_FILE] ?? ""}${CATALOG}`;
	return {
		args: recorded.args,
		input: { ...recorded.input, [WORKSPACE_FILE]: workspace },
		output: { ...recorded.output, [WORKSPACE_FILE]: workspace },
	};
};

/** Every file under `root` but git's own, by its path relative to `root`. */
const tree = (root: string): Record<string, string> =>
	Object.fromEntries(
		readdirSync(root, { recursive: true, encoding: "utf8" })
			.filter((file) => file !== ".git" && !file.startsWith(".git/") && statSync(join(root, file)).isFile())
			.map((file) => [file, readFileSync(join(root, file), "utf8")]),
	);

const names = readdirSync(FIXTURES)
	.filter((file) => file.endsWith(".json"))
	.map((file) => file.slice(0, -".json".length))
	.sort();

describe("savvy init writes the recorded files", () => {
	it("has every recorded run", () => {
		expect(names).toHaveLength(8);
	});

	for (const name of names) {
		it.effect(
			name,
			() =>
				Effect.gen(function* () {
					const { args, input, output } = fixture(name);
					const sandbox = yield* CliTest.sandbox({ path: process.env.PATH ?? "" });
					const repository = join(sandbox.root, "repository");
					for (const [file, content] of Object.entries(input)) {
						mkdirSync(dirname(join(repository, file)), { recursive: true });
						writeFileSync(join(repository, file), content);
					}
					const git = (...command: ReadonlyArray<string>) =>
						execFileSync("git", ["-C", repository, ...command], { stdio: "ignore" });
					git("init");
					git("remote", "add", "origin", "https://github.com/savvy-web/example.git");

					const result = yield* CliTest.run(BIN, ["init", ...args], {
						sandbox,
						cwd: repository,
						execPath: process.execPath,
						env: { FORCE_COLOR: "0" },
					});

					expect(result.stderr).not.toContain("✗");
					expect(result.exitCode).toBe(0);
					expect(tree(repository)).toEqual(output);
					const hooks = Object.keys(output).filter((file) => file.startsWith(".husky/"));
					expect(hooks.length).toBeGreaterThan(0);
					for (const hook of hooks) expect(statSync(join(repository, hook)).mode & 0o111, hook).not.toBe(0);
				}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
			{ timeout: 60_000 },
		);
	}
});
