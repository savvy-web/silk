import { describe, expect, it } from "@effect/vitest";
import { MemoryFileSystem } from "@effected/memfs";
import {
	LockfileReader,
	PackageManagerDetector,
	WorkspaceCatalogs,
	WorkspaceDiscovery,
	WorkspaceRoot,
} from "@effected/workspaces";
import { Effect, FileSystem, Layer, Path } from "effect";
import { runLintInit } from "../../src/commands/lint/init.js";
import { Capture } from "../utils/capture.js";

/** The schema of an older Biome, which `savvy init` moves only when a catalog says to what. */
const OLD = "https://biomejs.dev/schemas/2.3.0/schema.json";
const schemaUrl = (version: string) => `https://biomejs.dev/schemas/${version}/schema.json`;
const config = `{\n\t// kept\n\t"$schema": "${OLD}"\n}\n`;

/** `savvy init`'s lint step over a workspace on an in-memory volume, whose root is the working directory. */
const workspace = (catalogs: string, files: Readonly<Record<string, string>> = {}) => {
	const root = process.cwd();
	const at = (file: string) => `${root}/${file}`;
	const platform = Layer.merge(
		MemoryFileSystem.layerWith(
			Object.fromEntries(
				Object.entries({
					"package.json": '{ "name": "scratch", "version": "0.0.0" }',
					"pnpm-workspace.yaml": `packages:\n  - packages/*\n${catalogs}`,
					"packages/a/package.json": '{ "name": "a", "version": "0.0.0" }',
					"biome.json": config,
					"packages/a/biome.jsonc": config,
					...files,
				}).map(([file, content]) => [at(file), content]),
			),
		),
		Path.layer,
	);
	const WorkspaceRootLive = WorkspaceRoot.layer;
	const DiscoveryLive = WorkspaceDiscovery.layer().pipe(Layer.provide(WorkspaceRootLive));
	const CatalogsLive = WorkspaceCatalogs.layer().pipe(
		Layer.provide(LockfileReader.layer()),
		Layer.provide(Layer.mergeAll(DiscoveryLive, WorkspaceRootLive, PackageManagerDetector.layer)),
	);
	return Layer.mergeAll(DiscoveryLive, CatalogsLive, Capture.env).pipe(Layer.provideMerge(platform));
};

/** Run the step, then read both Biome configs back. */
const init = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const result = yield* Capture.run(runLintInit({ force: false, config: "lint-staged.config.ts", preset: "minimal" }));
	return {
		out: result.stdout.join("\n"),
		root: yield* fs.readFileString(`${process.cwd()}/biome.json`),
		leaf: yield* fs.readFileString(`${process.cwd()}/packages/a/biome.jsonc`),
	};
});

describe("savvy init and the catalog's Biome", () => {
	it.effect("takes the default catalog's exact version over ranges elsewhere", () =>
		Effect.gen(function* () {
			const { root } = yield* init;
			expect(root).toContain(schemaUrl("2.6.11"));
		}).pipe(
			Effect.provide(
				workspace('catalog:\n  "@biomejs/biome": 2.6.11\ncatalogs:\n  peers:\n    "@biomejs/biome": ^2.6.0\n'),
			),
		),
	);

	it.effect("takes the one exact version the exact entries agree on, ranges ignored", () =>
		Effect.gen(function* () {
			const { out, root } = yield* init;
			expect(root).toContain(schemaUrl("2.6.12"));
			expect(out).not.toContain("Left every");
		}).pipe(
			Effect.provide(
				workspace(
					'catalog:\n  "@biomejs/biome": ^2.6.0\ncatalogs:\n  lint:\n    "@biomejs/biome": 2.6.12\n  lint:peers:\n    "@biomejs/biome": ^2.6.0\n',
				),
			),
		),
	);

	it.effect("takes no version from ranges alone, and prints them as written", () =>
		Effect.gen(function* () {
			const { out, root } = yield* init;
			expect(root).toBe(config);
			expect(out).toContain("no catalog gives @biomejs/biome one exact version (a: ^2.6.0, b: >=2.6.0)");
		}).pipe(
			Effect.provide(
				workspace('catalogs:\n  a:\n    "@biomejs/biome": ^2.6.0\n  b:\n    "@biomejs/biome": ">=2.6.0"\n'),
			),
		),
	);

	it.effect("writes the catalog's version into every package root's config, keeping its comment", () =>
		Effect.gen(function* () {
			const { out, root, leaf } = yield* init;
			expect(root).toBe(config.replace(OLD, schemaUrl("2.6.11")));
			expect(leaf).toBe(config.replace(OLD, schemaUrl("2.6.11")));
			expect(out).toContain(`✓ Updated $schema in ${process.cwd()}/biome.json`);
			expect(out).toContain(`✓ Updated $schema in ${process.cwd()}/packages/a/biome.jsonc`);
		}).pipe(Effect.provide(workspace('catalogs:\n  lint:\n    "@biomejs/biome": 2.6.11\n'))),
	);

	it.effect("leaves every $schema alone and says nothing with no catalog entry", () =>
		Effect.gen(function* () {
			const { out, root, leaf } = yield* init;
			expect([root, leaf]).toEqual([config, config]);
			expect(out).not.toContain("$schema");
		}).pipe(Effect.provide(workspace("catalog:\n  effect: ^4.0.0\n"))),
	);

	it.effect("prefers the default catalog when catalogs disagree", () =>
		Effect.gen(function* () {
			const { root } = yield* init;
			expect(root).toContain(schemaUrl("2.6.11"));
		}).pipe(
			Effect.provide(
				workspace('catalog:\n  "@biomejs/biome": 2.6.11\ncatalogs:\n  old:\n    "@biomejs/biome": 2.5.0\n'),
			),
		),
	);

	it.effect("leaves every $schema alone and says so when catalogs disagree with no default", () =>
		Effect.gen(function* () {
			const { out, root, leaf } = yield* init;
			expect([root, leaf]).toEqual([config, config]);
			expect(out).toContain(
				"⚠ Left every biome $schema alone: the catalogs disagree on @biomejs/biome (new: 2.6.11, old: 2.5.0)",
			);
		}).pipe(
			Effect.provide(
				workspace('catalogs:\n  new:\n    "@biomejs/biome": 2.6.11\n  old:\n    "@biomejs/biome": 2.5.0\n'),
			),
		),
	);

	it.effect.each(["^2.6.11", "~2.6.11", "<3.0.0", "2 || 3"])(
		"leaves every $schema alone and says so when the catalog names the range %s",
		(range) =>
			Effect.gen(function* () {
				const { out, root } = yield* init;
				expect(root).toBe(config);
				expect(out).toContain(`gives @biomejs/biome "${range}", which is not one exact version`);
			}).pipe(Effect.provide(workspace(`catalog:\n  "@biomejs/biome": "${range}"\n`))),
	);

	it.effect("warns about a config it cannot parse, syncs the others and does not fail", () =>
		Effect.gen(function* () {
			const { out, leaf } = yield* init;
			expect(out).toContain(`⚠ Could not sync biome $schema: ${process.cwd()}/biome.json: `);
			expect(leaf).toContain(schemaUrl("2.6.11"));
			expect(out).toContain("✓ lint-staged is ready to use");
		}).pipe(Effect.provide(workspace('catalog:\n  "@biomejs/biome": 2.6.11\n', { "biome.json": "{ not json" }))),
	);

	it.effect("handles every other file past a hook it cannot read, then fails naming it", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const out: Array<string> = [];
			const error = yield* Effect.flip(
				runLintInit({ force: false, config: "lint-staged.config.ts", preset: "silk" }).pipe(
					Effect.provide(Capture.layer(out)),
				),
			);
			expect(error.message).toBe("lint-staged init could not finish 1 file(s)");
			expect(error.detail).toEqual([expect.stringMatching(/^\.husky\/post-merge: /)]);
			expect(out).toContain("✓ Created lint-staged.config.ts (preset: silk)");
			expect(out.join("\n")).not.toContain("lint-staged is ready to use");
			expect((yield* fs.stat(`${process.cwd()}/.husky/post-commit`)).mode & 0o777).toBe(0o755);
		}).pipe(
			// The markers of a section that never ends.
			Effect.provide(
				workspace("", {
					".husky/post-merge": "#!/usr/bin/env sh\n# --- BEGIN SAVVY-HOOKS MANAGED SECTION ---\n",
				}),
			),
		),
	);
});
