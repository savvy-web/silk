import { assert, describe, it } from "@effect/vitest";
import { UpdateReport } from "@savvy-web/sdk/plan";
import { Effect, FileSystem, Schema } from "effect";
import { renovatedFiles, runRenovate } from "../../../src/update/renovate.js";
import { repository } from "../../utils/update.js";

const lockfile = (silk: string) =>
	`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      '@savvy-web/silk':\n        specifier: ^${silk}\n        version: ${silk}\n`;

const files = (silk: string, more: Readonly<Record<string, string>> = {}) => ({
	"/repo/package.json": JSON.stringify({
		name: "root",
		private: true,
		devDependencies: { "@savvy-web/silk": "^6.0.0" },
	}),
	"/repo/pnpm-workspace.yaml": "packages:\n  - packages/*\n",
	"/repo/pnpm-lock.yaml": lockfile(silk),
	"/repo/packages/a/package.json": JSON.stringify({ name: "a", version: "1.0.0" }),
	"/repo/biome.json": `${JSON.stringify({ $schema: "https://biomejs.dev/schemas/2.0.0/schema.json" }, null, "\t")}\n`,
	...more,
});

const run = (params: { readonly biome?: string } = {}) =>
	runRenovate({ root: "/repo", repository: "savvy-web/repo", env: {}, platform: "linux", secrets: [], ...params });

describe("runRenovate", () => {
	it.effect("brings Silk's files up and names what it did, in the contract's words", () =>
		Effect.gen(function* () {
			const result = yield* run({ biome: "2.6.11" });
			assert.strictEqual(result.step.step, "renovate");
			assert.strictEqual(result.step.conclusion, "success", result.step.output);
			assert.isUndefined(result.step.output);
			assert.deepInclude(result.renovation, {
				files: [{ path: "biome.json", state: "updated" }],
			});
			const fs = yield* FileSystem.FileSystem;
			assert.include(yield* fs.readFileString("/repo/biome.json"), "/2.6.11/");
			Schema.encodeUnknownSync(UpdateReport.fields.renovation)(result.renovation);
		}).pipe(Effect.provide(repository(files("6.0.0")))),
	);

	it.effect("takes the catalog's Biome over the operation's", () =>
		Effect.gen(function* () {
			yield* run({ biome: "2.6.9" });
			const fs = yield* FileSystem.FileSystem;
			assert.include(yield* fs.readFileString("/repo/biome.json"), "/2.6.11/");
		}).pipe(
			Effect.provide(
				repository(
					files("6.0.0", {
						"/repo/pnpm-workspace.yaml": "packages:\n  - packages/*\ncatalog:\n  '@biomejs/biome': 2.6.11\n",
					}),
				),
			),
		),
	);

	it.effect("is skipped, with the reason, for a Silk older than 6.0", () =>
		Effect.gen(function* () {
			const result = yield* run();
			assert.strictEqual(result.step.conclusion, "skipped");
			assert.isTrue(result.renovation !== undefined && "skipped" in result.renovation);
			Schema.encodeUnknownSync(UpdateReport.fields.renovation)(result.renovation);
		}).pipe(Effect.provide(repository(files("5.0.0")))),
	);

	it.effect("fails and names a file it could not use", () =>
		Effect.gen(function* () {
			const result = yield* run();
			assert.strictEqual(result.step.conclusion, "failure");
			assert.include(result.step.output as string, ".changeset/config.json");
			const renovation = result.renovation;
			assert.isTrue(renovation !== undefined && "files" in renovation);
			if (renovation !== undefined && "files" in renovation) {
				assert.include(
					renovation.files.map((file) => `${file.path} ${file.state}`),
					".changeset/config.json failed",
				);
			}
		}).pipe(Effect.provide(repository(files("6.0.0", { "/repo/.changeset/config.json": "{ not json" })))),
	);

	it.effect("fails in plain words when the repository cannot be read", () =>
		Effect.gen(function* () {
			const result = yield* run();
			assert.strictEqual(result.step.conclusion, "failure");
			assert.isUndefined(result.renovation);
			assert.isDefined(result.step.output);
		}).pipe(Effect.provide(repository({ "/repo/package.json": "{ not json" }))),
	);
});

describe("renovatedFiles", () => {
	it("keeps the failed and the changed files when there are more than the report holds", () => {
		const outcomes = [
			...Array.from({ length: 120 }, (_, index) => ({ _tag: "Unchanged", path: `same-${index}` }) as const),
			{ _tag: "Kept", path: "kept" } as const,
			{ _tag: "Created", path: "new" } as const,
			{ _tag: "Failed", path: 'bad "name"' } as const,
		];
		const kept = renovatedFiles(outcomes);
		assert.lengthOf(kept, 100);
		assert.deepStrictEqual(
			kept.slice(0, 3).map((file) => [file.path, file.state]),
			[
				["bad ?name?", "failed"],
				["new", "created"],
				["kept", "kept"],
			],
		);
	});
});
