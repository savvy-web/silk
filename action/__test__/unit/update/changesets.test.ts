import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { CatalogAssemblyError } from "@effected/npm";
import { Changesets } from "@savvy-web/silk-engine";
import { Effect, FileSystem, Layer } from "effect";
import { changesetsLayer, runChangesets } from "../../../src/update/changesets.js";

const GIT_ENV = {
	PATH: process.env.PATH ?? "",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
	execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

const put = (root: string, files: Readonly<Record<string, unknown>>) => {
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(dirname(`${root}/${file}`), { recursive: true });
		writeFileSync(`${root}/${file}`, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
	}
};

const member = (range: string) => ({ name: "@x/a", version: "1.0.0", dependencies: { "left-pad": range } });

/** A depth-1 clone of a two-commit repository, with one dependency moved in its work tree. */
const arrange = (changesets = true) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const temp = yield* fs.makeTempDirectoryScoped({ prefix: "silk-update-changesets-" });
		const origin = `${temp}/origin`;
		put(origin, {
			"package.json": { name: "root", version: "0.0.0", private: true },
			"pnpm-workspace.yaml": "packages:\n  - packages/*\n",
			"packages/a/package.json": member("^1.0.0"),
			...(changesets ? { ".changeset/config.json": { changelog: false, commit: false, access: "public" } } : {}),
		});
		git(origin, "init", "-q", "-b", "main");
		git(origin, "add", "-A");
		git(origin, "commit", "-q", "-m", "one");
		put(origin, { "README.md": "two\n" });
		git(origin, "add", "-A");
		git(origin, "commit", "-q", "-m", "two");
		const root = `${temp}/clone`;
		git(temp, "clone", "-q", "--depth", "1", `file://${origin}`, root);
		assert.strictEqual(git(root, "rev-list", "--count", "HEAD"), "1");
		const from = git(root, "rev-parse", "HEAD");
		put(root, { "packages/a/package.json": member("^2.0.0") });
		return { root, from };
	});

const run = (given: { root: string; from: string }) =>
	runChangesets({ ...given, secrets: [] }).pipe(Effect.provide(changesetsLayer(given.root)));

/** A `DepsRegen` whose plan fails with `error`. */
const failing = (error: unknown) =>
	Layer.succeed(Changesets.DepsRegen, {
		plan: () => Effect.fail(error),
		execute: () => Effect.die("nothing was planned"),
	} as unknown as Changesets.DepsRegenShape);

describe("runChangesets", () => {
	it.live("writes the dependency changeset against the checked-out commit, on a depth-1 clone", () =>
		Effect.gen(function* () {
			const given = yield* arrange();
			const step = yield* run(given);
			assert.strictEqual(step.conclusion, "success", step.output);
			assert.strictEqual(step.step, "changesets");
			const written = readdirSync(`${given.root}/.changeset`).filter((file) => file.endsWith(".md"));
			assert.lengthOf(written, 1);
			const text = readFileSync(`${given.root}/.changeset/${written[0]}`, "utf8");
			assert.include(text, "left-pad");
			assert.include(text, "^2.0.0");
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	it.live("is skipped where there is no .changeset directory, and creates none", () =>
		Effect.gen(function* () {
			const given = yield* arrange(false);
			const step = yield* run(given);
			assert.strictEqual(step.conclusion, "skipped");
			assert.isFalse(existsSync(`${given.root}/.changeset`));
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	for (const [name, error] of [
		[
			"the catalogs cannot be assembled",
			new CatalogAssemblyError({ source: "hooks", path: "a-plugin", cause: new Error("not on disk") }),
		],
		[
			"a config dependency was not replayed",
			new Changesets.HookReplayError({ ref: "worktree", declared: { "a-plugin": "1.1.0" }, missing: ["a-plugin"] }),
		],
	] as const) {
		it.live(`says in plain words that the new catalogs are not on disk when ${name}`, () =>
			Effect.gen(function* () {
				const given = yield* arrange();
				const step = yield* runChangesets({ ...given, secrets: [] }).pipe(Effect.provide(failing(error)));
				assert.strictEqual(step.conclusion, "failure");
				assert.include(step.output as string, "catalogs of the config dependencies are not on disk");
				assert.include(step.output as string, "a-plugin");
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
		);
	}

	it.live("fails with git's words for a commit that is not there", () =>
		Effect.gen(function* () {
			const given = yield* arrange();
			const step = yield* run({ ...given, from: "0".repeat(40) });
			assert.strictEqual(step.conclusion, "failure");
			assert.include(step.output as string, "0000000");
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);
});
