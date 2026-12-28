import { assert, describe, it } from "@effect/vitest";
import { MemoryFileSystem } from "@effected/memfs";
import { NpmRegistry } from "@effected/npm";
import { PackageJsonFile } from "@effected/package-json";
import { Effect, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import { apply } from "../../../src/update/apply.js";
import { readInventory } from "../../../src/update/inventory.js";
import { resolve } from "../../../src/update/resolve.js";
import type { Seeded } from "../../utils/update.js";
import { NOW, contents, repository, seed, update } from "../../utils/update.js";
import { EFFECTED, OKFIT, SILK, SINGLE } from "../../utils/update-fixtures.js";

type Operation = ReturnType<typeof update>;

const run = (files: Readonly<Record<string, string>>, operation: Operation, packages: Record<string, Seeded>) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(Date.parse(NOW));
		const found = yield* readInventory("/repo", { env: { HOME: "/home" }, platform: "linux" });
		const resolution = yield* resolve(found, operation);
		const changed = yield* apply("/repo", resolution);
		const workspaceFile = yield* (yield* FileSystem.FileSystem).exists("/repo/pnpm-workspace.yaml");
		return { changed, resolution, workspaceFile, after: yield* contents(files) };
	}).pipe(Effect.provide(Layer.mergeAll(repository(files), NpmRegistry.layerSeeded(seed(packages)))));

/** `files` with each `[file, from, to]` replaced once, which must be there. */
const replaced = (
	files: Readonly<Record<string, string>>,
	...replacements: ReadonlyArray<readonly [string, string, string]>
) => {
	const next: Record<string, string> = { ...files };
	for (const [file, from, to] of replacements) {
		assert.include(next[file], from);
		next[file] = (next[file] as string).replace(from, to);
	}
	return next;
};

describe("apply", () => {
	it.effect("silk: moves the versions, a config dependency, a dependency and its peer, byte for byte", () =>
		Effect.gen(function* () {
			const result = yield* run(
				SILK,
				update({
					versions: { node: "26.15.0", pnpm: "12.31.0", biome: "2.7.0" },
					dependencies: { "@types/mdast": "latest", "mdast-util-*": "latest" },
					peers: { "@types/mdast": "every" },
					configDependencies: { "@effected/pnpm-plugin-effected": "latest" },
				}),
				{
					pnpm: { versions: ["12.30.1", "12.31.0"] },
					"@types/mdast": { versions: ["4.0.4", "4.0.6"] },
					"mdast-util-heading-range": { versions: ["4.0.0"] },
					"@effected/pnpm-plugin-effected": { versions: ["0.33.2", "0.34.0"] },
				},
			);
			const member = "/repo/packages/silk/package.json";
			assert.deepStrictEqual(
				result.after,
				replaced(
					SILK,
					["/repo/package.json", '"12.30.1"', '"12.31.0"'],
					["/repo/package.json", '"26.10.0"', '"26.15.0"'],
					[member, '"~4.0.4"', '"~4.0.6"'],
					[member, '"~4.0.0"', '"~4.0.6"'],
					["/repo/pnpm-workspace.yaml", "0.33.2", "0.34.0"],
				),
			);
			assert.deepStrictEqual(result.changed, ["package.json", "packages/silk/package.json", "pnpm-workspace.yaml"]);
		}),
	);

	it.effect("okfit: keeps the comments, the blank line, the quoting and a member's spaces", () =>
		Effect.gen(function* () {
			const result = yield* run(
				OKFIT,
				update({ versions: { bun: "1.5.0" }, dependencies: { pluginfinity: "latest" } }),
				{
					pluginfinity: { versions: ["0.9.3", "0.10.0"] },
					"@savvy-web/pnpm-plugin-silk": { versions: ["6.2.0", "6.3.0"] },
					"@tsdoctor/pnpm-plugin-tsdoctor": { versions: ["0.2.21", "0.3.0"] },
				},
			);
			assert.deepStrictEqual(
				result.after,
				replaced(
					OKFIT,
					["/repo/package.json", '"1.4.2"', '"1.5.0"'],
					["/repo/package.json", '"^0.9.3"', '"^0.10.0"'],
					["/repo/packages/plugin/package.json", '"0.9.3"', '"0.10.0"'],
					["/repo/pnpm-workspace.yaml", "6.2.0", "6.3.0"],
					["/repo/pnpm-workspace.yaml", "0.2.21", "0.3.0"],
				),
			);
		}),
	);

	it.effect("effected: keeps operators, drops integrity suffixes and writes no final newline where none was", () =>
		Effect.gen(function* () {
			const result = yield* run(
				EFFECTED,
				update({ versions: { node: "26.16.0", pnpm: "12.32.0" }, dependencies: { ini: "latest", semver: "latest" } }),
				{
					pnpm: { versions: ["12.31.0", "12.32.0"] },
					ini: { versions: ["7.0.0", "7.0.1"] },
					"@savvy-web/pnpm-plugin-silk": { versions: ["6.2.0", "6.4.0"] },
				},
			);
			const member = "/repo/packages/npm/package.json";
			assert.deepStrictEqual(
				result.after,
				replaced(
					EFFECTED,
					["/repo/package.json", '"^12.31.0+sha512.0123456789abcdef"', '"^12.32.0"'],
					["/repo/package.json", '"pnpm@12.31.0+sha512.0123456789abcdef"', '"pnpm@12.32.0"'],
					["/repo/package.json", '"^26.15.0"', '"26.16.0"'],
					[member, '"~7.0.0"', '"~7.0.1"'],
					[member, '"ini": "7.0.0"', '"ini": "7.0.1"'],
					["/repo/pnpm-workspace.yaml", "6.2.0+sha512-abc", "6.4.0"],
				),
			);
			assert.isFalse(result.after[member]?.endsWith("\n"));
			assert.deepStrictEqual(
				result.resolution.held.map((entry) => [entry.name, entry.reason]),
				[["semver", "unsupported-range"]],
			);
		}),
	);

	it.effect("a repository with no workspace file: moves everything and creates no workspace file", () =>
		Effect.gen(function* () {
			const result = yield* run(
				SINGLE,
				update({ versions: { node: "26.15.0", pnpm: "12.31.0" }, dependencies: { ini: "latest" } }),
				{ pnpm: { versions: ["12.30.0", "12.31.0"] }, ini: { versions: ["7.0.0", "7.0.1"] } },
			);
			assert.deepStrictEqual(
				result.after,
				replaced(
					SINGLE,
					["/repo/package.json", '"12.30.0"', '"12.31.0"'],
					["/repo/package.json", '"26.10.0"', '"26.15.0"'],
					["/repo/package.json", '"^7.0.0"', '"^7.0.1"'],
				),
			);
			assert.deepStrictEqual(result.changed, ["package.json"]);
			assert.isFalse(result.workspaceFile);
		}),
	);

	it.effect("writes nothing on an unchanged run", () =>
		Effect.gen(function* () {
			const result = yield* run(SILK, update({ versions: { node: "26.10.0", pnpm: "12.30.1" } }), {
				"@effected/pnpm-plugin-effected": { versions: ["0.33.2"] },
				"@okfit/pnpm-plugin-okfit": { versions: ["0.1.14"] },
			});
			assert.deepStrictEqual(result.changed, []);
			assert.deepStrictEqual(result.after, { ...SILK });
			const untouched = yield* apply("/repo", result.resolution).pipe(
				Effect.provide(
					PackageJsonFile.layer.pipe(
						Layer.provideMerge(MemoryFileSystem.layerDying),
						Layer.provideMerge(MemoryFileSystem.layerWithPath()),
					),
					{ local: true },
				),
				Effect.exit,
			);
			assert.strictEqual(untouched._tag, "Success");
		}),
	);

	it.effect("keeps each file's mode", () =>
		Effect.gen(function* () {
			const files = ["/repo/package.json", "/repo/pnpm-workspace.yaml"];
			const modes = yield* Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				for (const file of files) yield* fs.chmod(file, 0o600);
				yield* apply("/repo", {
					moves: [],
					held: [],
					failed: [],
					omitted: { moves: 0, held: 0 },
					heldDependencies: new Set<string>(),
					unmatched: [],
					edits: [
						{ _tag: "Manifest", file: "package.json", path: ["name"], value: "renamed" },
						{ _tag: "ConfigDependency", name: "@okfit/pnpm-plugin-okfit", value: "0.2.0" },
					],
				});
				return yield* Effect.forEach(files, (file) => Effect.map(fs.stat(file), (info) => info.mode & 0o777));
			}).pipe(Effect.provide(repository(SILK)));
			assert.deepStrictEqual(modes, [0o600, 0o600]);
		}),
	);

	it.effect("says which file it could not write", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				apply("/repo", {
					moves: [],
					held: [],
					failed: [],
					omitted: { moves: 0, held: 0 },
					heldDependencies: new Set<string>(),
					unmatched: [],
					edits: [{ _tag: "Manifest", file: "packages/gone/package.json", path: ["name"], value: "x" }],
				}).pipe(Effect.provide(repository(SILK))),
			);
			assert.strictEqual(error.file, "packages/gone/package.json");
		}),
	);
});
