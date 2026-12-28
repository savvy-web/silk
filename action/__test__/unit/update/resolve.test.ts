import { assert, describe, it } from "@effect/vitest";
import { NpmRegistry, RegistryReadError } from "@effected/npm";
import { MAX_UPDATE_MOVES } from "@savvy-web/sdk/plan";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import type { Inventory, ManifestDependency } from "../../../src/update/inventory.js";
import { resolve } from "../../../src/update/resolve.js";
import { reportText } from "../../../src/update/text.js";
import type { Seeded } from "../../utils/update.js";
import { NOW, NPMJS, inventory, npmConfig, seed, update } from "../../utils/update.js";

type Operation = ReturnType<typeof update>;

const run = (found: Inventory, operation: Operation, packages: Readonly<Record<string, Seeded>> = {}) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(Date.parse(NOW));
		return yield* resolve(found, operation);
	}).pipe(Effect.provide(NpmRegistry.layerSeeded(seed(packages))));

const dependency = (
	name: string,
	specifier: string,
	section: ManifestDependency["section"] = "dependencies",
): ManifestDependency => ({ name, specifier, section });

const manifest = (file: string, ...dependencies: ReadonlyArray<ManifestDependency>) => ({ file, dependencies });
const one = (...dependencies: ReadonlyArray<ManifestDependency>) =>
	inventory({ manifests: [manifest("package.json", ...dependencies)] });

const moved = (resolution: {
	readonly moves: ReadonlyArray<{ kind: string; name: string; from: string; to: string }>;
}) => resolution.moves.map(({ kind, name, from, to }) => [kind, name, from, to]);

const held = (resolution: {
	readonly held: ReadonlyArray<{ name: string; current: string; newest?: string; reason: string }>;
}) => resolution.held.map(({ name, current, newest, reason }) => [name, current, newest ?? null, reason]);

describe("resolve: dependencies", () => {
	const latest = update({ dependencies: { thing: "latest" } });

	it.effect("moves to the latest tag, across a major, keeping the operator", () =>
		Effect.gen(function* () {
			const result = yield* run(one(dependency("thing", "^1.0.0")), latest, {
				thing: { versions: ["1.0.0", "2.1.0", "3.0.0"], latest: "2.1.0" },
			});
			assert.deepStrictEqual(moved(result), [["dependency", "thing", "^1.0.0", "^2.1.0"]]);
			assert.deepStrictEqual(result.edits, [
				{ _tag: "Manifest", file: "package.json", path: ["dependencies", "thing"], value: "^2.1.0" },
			]);
			assert.deepStrictEqual(held(result), []);
		}),
	);

	it.effect("takes the newest older version while the tag is too young, and says so", () =>
		Effect.gen(function* () {
			const result = yield* run(one(dependency("thing", "1.0.0")), latest, {
				thing: { versions: ["1.0.0", "1.1.0", "1.2.0"], young: ["1.2.0"] },
			});
			assert.deepStrictEqual(moved(result), [["dependency", "thing", "1.0.0", "1.1.0"]]);
			assert.deepStrictEqual(held(result), [["thing", "1.0.0", "1.2.0", "too-young"]]);
		}),
	);

	it.effect("never moves a dependency down for latest", () =>
		Effect.gen(function* () {
			const result = yield* run(one(dependency("thing", "3.0.0")), latest, {
				thing: { versions: ["2.0.0", "3.0.0"], latest: "2.0.0" },
			});
			assert.deepStrictEqual([moved(result), held(result)], [[], []]);
		}),
	);

	it.effect("takes the newest of a range that is old enough, and names both newer ones", () =>
		Effect.gen(function* () {
			const result = yield* run(one(dependency("thing", "~1.0.0")), update({ dependencies: { thing: "^1.0.0" } }), {
				thing: { versions: ["1.0.0", "1.1.0", "1.2.0", "2.0.0"], young: ["1.2.0"] },
			});
			assert.deepStrictEqual(moved(result), [["dependency", "thing", "~1.0.0", "~1.1.0"]]);
			assert.deepStrictEqual(held(result), [
				["thing", "~1.0.0", "1.2.0", "too-young"],
				["thing", "~1.0.0", "2.0.0", "outside-range"],
			]);
		}),
	);

	it.effect("prefers the version tagged latest within a range, and never goes above it", () =>
		Effect.gen(function* () {
			const to = (current: string, latest: string, young: ReadonlyArray<string> = []) =>
				Effect.map(
					run(one(dependency("thing", current)), update({ dependencies: { thing: "^1.0.0 || ^3.0.0" } }), {
						thing: { versions: ["0.9.0", "1.0.0", "1.1.0", "1.2.0", "1.9.0", "2.0.0", "3.0.0"], latest, young },
					}),
					(result) => [moved(result).map(([, , , version]) => version), held(result).map((entry) => entry[3])],
				);
			assert.deepStrictEqual(yield* to("1.0.0", "1.1.0"), [["1.1.0"], []]);
			// The tag is where the repository already is: nothing above it is taken.
			assert.deepStrictEqual(yield* to("1.1.0", "1.1.0"), [[], []]);
			// Already above the tag: not moved down, and not further up.
			assert.deepStrictEqual(yield* to("1.9.0", "1.1.0"), [[], []]);
			assert.deepStrictEqual(yield* to("1.0.0", "1.2.0", ["1.2.0"]), [["1.1.0"], ["too-young"]]);
			// A tag in a gap of the range, or above it, caps the choice.
			assert.deepStrictEqual(yield* to("1.0.0", "2.0.0"), [["1.9.0"], ["outside-range"]]);
			// A tag below the range names an older line: the newest that fits.
			assert.deepStrictEqual(yield* to("1.0.0", "0.9.0"), [["3.0.0"], []]);
		}),
	);

	it.effect("never moves down to a range below the current version, and says it is outside", () =>
		Effect.gen(function* () {
			const operation = update({ dependencies: { thing: "^2.0.0" } });
			const newer = yield* run(one(dependency("thing", "3.0.0")), operation, {
				thing: { versions: ["2.0.0", "2.5.0", "3.0.0", "3.1.0"] },
			});
			const newest = yield* run(one(dependency("thing", "3.0.0")), operation, {
				thing: { versions: ["2.0.0", "3.0.0"] },
			});
			assert.deepStrictEqual([moved(newer), held(newer)], [[], [["thing", "3.0.0", "3.1.0", "outside-range"]]]);
			assert.deepStrictEqual([moved(newest), held(newest)], [[], [["thing", "3.0.0", null, "outside-range"]]]);
		}),
	);

	it.effect("moves a partial range with its operator, written in full", () =>
		Effect.gen(function* () {
			const result = yield* run(
				one(dependency("a", "^3"), dependency("b", "~1.2"), dependency("c", "^3.x"), dependency("d", "3")),
				update({ dependencies: { "*": "latest" } }),
				{
					a: { versions: ["3.0.0", "3.4.0"] },
					b: { versions: ["1.2.0", "1.3.0"] },
					c: { versions: ["3.1.0"] },
				},
			);
			assert.deepStrictEqual(moved(result), [
				["dependency", "a", "^3", "^3.4.0"],
				["dependency", "b", "~1.2", "~1.3.0"],
				["dependency", "c", "^3.x", "^3.1.0"],
			]);
			assert.deepStrictEqual(held(result), [["d", "3", null, "unsupported-range"]]);
		}),
	);

	it.effect("takes the pattern with the most literal characters", () =>
		Effect.gen(function* () {
			const result = yield* run(
				one(dependency("eslint-plugin-a", "1.0.0")),
				update({ dependencies: { "eslint-*": "latest", "eslint-plugin-*": "~1.0.0" } }),
				{ "eslint-plugin-a": { versions: ["1.0.0", "1.0.1", "2.0.0"] } },
			);
			assert.deepStrictEqual(moved(result), [["dependency", "eslint-plugin-a", "1.0.0", "1.0.1"]]);
		}),
	);

	it.effect("says a newer version is outside the range when nothing moves", () =>
		Effect.gen(function* () {
			const result = yield* run(one(dependency("thing", "1.1.0")), update({ dependencies: { thing: "^1.0.0" } }), {
				thing: { versions: ["1.1.0", "2.0.0"] },
			});
			assert.deepStrictEqual([moved(result), held(result)], [[], [["thing", "1.1.0", "2.0.0", "outside-range"]]]);
		}),
	);

	it.effect("takes a prerelease only when the range or the current version is one", () =>
		Effect.gen(function* () {
			const packages = { thing: { versions: ["1.0.0", "1.1.0-beta.1", "1.1.0-beta.2"], latest: "1.1.0-beta.2" } };
			const stable = yield* run(
				one(dependency("thing", "1.0.0")),
				update({ dependencies: { thing: "^1.0.0" } }),
				packages,
			);
			const ranged = yield* run(
				one(dependency("thing", "1.0.0")),
				update({ dependencies: { thing: "^1.1.0-beta.1" } }),
				packages,
			);
			const current = yield* run(one(dependency("thing", "1.1.0-beta.1")), latest, packages);
			assert.deepStrictEqual(moved(stable), []);
			assert.deepStrictEqual(moved(ranged), [["dependency", "thing", "1.0.0", "1.1.0-beta.2"]]);
			assert.deepStrictEqual(moved(current), [["dependency", "thing", "1.1.0-beta.1", "1.1.0-beta.2"]]);
		}),
	);

	it.effect("does not fall back to a prerelease under a tag that is too young", () =>
		Effect.gen(function* () {
			const result = yield* run(one(dependency("thing", "1.0.0")), latest, {
				thing: { versions: ["1.0.0", "1.5.0-beta.1", "2.0.0"], young: ["2.0.0"] },
			});
			assert.deepStrictEqual([moved(result), held(result)], [[], [["thing", "1.0.0", "2.0.0", "too-young"]]]);
		}),
	);

	it.effect("holds a range or an exact version the registry has nothing for", () =>
		Effect.gen(function* () {
			const found = inventory({
				manifests: [manifest("package.json", dependency("thing", "1.0.0"))],
				pnpm: [{ field: "devEngines", specifier: "12.30.0", path: ["devEngines", "packageManager", "version"] }],
			});
			const result = yield* run(found, update({ versions: { pnpm: "12.99.0" }, dependencies: { thing: "^9.0.0" } }), {
				thing: { versions: ["1.0.0"] },
				pnpm: { versions: ["12.30.0"] },
			});
			assert.deepStrictEqual(held(result), [
				["pnpm", "12.30.0", "12.99.0", "not-found"],
				["thing", "1.0.0", "1.0.0", "not-found"],
			]);
			assert.deepStrictEqual(
				result.failed.map((failure) => failure.name),
				["pnpm", "thing"],
			);
		}),
	);

	it.effect("leaves catalog and workspace specifiers alone, silently, and holds what it does not rewrite", () =>
		Effect.gen(function* () {
			const result = yield* run(
				one(
					dependency("a", "catalog:silk"),
					dependency("b", "workspace:*"),
					dependency("c", "file:../c"),
					dependency("d", ">=1.0.0 <2.0.0"),
					dependency("e", "npm:other@^1.0.0"),
					dependency("f", ">=1.0.0"),
					dependency("g", "latest"),
				),
				update({ dependencies: { "*": "latest" } }),
			);
			assert.deepStrictEqual(moved(result), []);
			assert.deepStrictEqual(
				held(result).map(([name, , , reason]) => [name, reason]),
				[
					["d", "unsupported-range"],
					["e", "unsupported-range"],
					["f", "unsupported-range"],
					["g", "unsupported-range"],
				],
			);
		}),
	);

	it.effect("moves one dependency in every manifest and reports each different from once", () =>
		Effect.gen(function* () {
			const found = inventory({
				manifests: [
					manifest("package.json", dependency("thing", "^1.0.0", "devDependencies")),
					manifest("packages/a/package.json", dependency("thing", "^1.0.0")),
					manifest("packages/b/package.json", dependency("thing", "1.0.0", "optionalDependencies")),
				],
			});
			const result = yield* run(found, latest, { thing: { versions: ["1.0.0", "1.5.0"] } });
			assert.deepStrictEqual(moved(result), [
				["dependency", "thing", "1.0.0", "1.5.0"],
				["dependency", "thing", "^1.0.0", "^1.5.0"],
			]);
			assert.strictEqual(result.edits.length, 3);
		}),
	);

	it.effect("takes the rule of the exact name over a pattern, and a star does not cross a slash", () =>
		Effect.gen(function* () {
			const result = yield* run(
				one(dependency("@scope/a", "1.0.0"), dependency("@scope/b", "1.0.0"), dependency("@other/c", "1.0.0")),
				update({ dependencies: { "@scope/*": "latest", "@scope/b": "~1.0.0", "*": "latest" } }),
				{
					"@scope/a": { versions: ["1.0.0", "2.0.0"] },
					"@scope/b": { versions: ["1.0.0", "1.0.1", "2.0.0"] },
				},
			);
			assert.deepStrictEqual(moved(result), [
				["dependency", "@scope/a", "1.0.0", "2.0.0"],
				["dependency", "@scope/b", "1.0.0", "1.0.1"],
			]);
		}),
	);
});

describe("resolve: the release age", () => {
	const young = { thing: { versions: ["1.0.0", "1.1.0"], young: ["1.1.0"] } };
	const exempt = (exclude: ReadonlyArray<string>) =>
		inventory({
			manifests: [manifest("package.json", dependency("thing", "1.0.0"))],
			releaseAge: { minutes: 1440, exclude, ignoreMissingTime: true },
		});
	const latest = update({ dependencies: { thing: "latest" } });

	it.effect("exempts a name, a pattern and the versions a name@version entry names", () =>
		Effect.gen(function* () {
			for (const entry of ["thing", "th*", "thing@1.1.0", "thing@9.0.0 || 1.1.0"]) {
				const result = yield* run(exempt([entry]), latest, young);
				assert.deepStrictEqual(moved(result), [["dependency", "thing", "1.0.0", "1.1.0"]], entry);
			}
			for (const entry of ["other", "thing@1.0.0"]) {
				const result = yield* run(exempt([entry]), latest, young);
				assert.deepStrictEqual(moved(result), [], entry);
			}
		}),
	);

	it.effect("passes a package whose registry states no time, unless pnpm is told otherwise", () =>
		Effect.gen(function* () {
			const bare = {
				registries: { [NPMJS]: { thing: { "1.0.0": {}, "1.1.0": {} } } },
				distTags: { thing: { latest: "1.1.0" } },
			};
			const at = (ignoreMissingTime: boolean) =>
				resolve(
					inventory({
						manifests: [manifest("package.json", dependency("thing", "1.0.0"))],
						releaseAge: { minutes: 1440, exclude: [], ignoreMissingTime },
					}),
					latest,
				).pipe(Effect.provide(NpmRegistry.layerSeeded(bare)));
			assert.strictEqual((yield* at(true)).moves.length, 1);
			assert.deepStrictEqual(held(yield* at(false)), [["thing", "1.0.0", "1.1.0", "too-young"]]);
		}),
	);
});

describe("resolve: versions, config dependencies and peers", () => {
	const found = inventory({
		runtimes: [
			{ name: "node", specifier: "^26.10.0", path: ["devEngines", "runtime", 0, "version"] },
			{ name: "bun", specifier: "1.4.2", path: ["devEngines", "runtime", 1, "version"] },
		],
		pnpm: [
			{ field: "devEngines", specifier: "^12.30.0+sha512.abc", path: ["devEngines", "packageManager", "version"] },
			{ field: "packageManager", specifier: "12.30.0+sha512.abc", path: ["packageManager"] },
		],
	});

	it.effect("writes the exact version both ways, bare for a runtime, never adding one", () =>
		Effect.gen(function* () {
			const result = yield* run(found, update({ versions: { node: "26.9.0", deno: "2.0.0", pnpm: "12.31.0" } }), {
				pnpm: { versions: ["12.30.0", "12.31.0"] },
			});
			assert.deepStrictEqual(moved(result), [
				["runtime", "node", "^26.10.0", "26.9.0"],
				["package-manager", "pnpm", "12.30.0", "12.31.0"],
				["package-manager", "pnpm", "^12.30.0", "^12.31.0"],
			]);
			assert.deepStrictEqual(
				result.edits.map((edit) => edit.value),
				["26.9.0", "^12.31.0", "pnpm@12.31.0"],
			);
		}),
	);

	it.effect("holds a young pnpm, and reads no registry when pnpm is already there", () =>
		Effect.gen(function* () {
			const result = yield* run(found, update({ versions: { pnpm: "12.31.0" } }), {
				pnpm: { versions: ["12.30.0", "12.31.0"], young: ["12.31.0"] },
			});
			assert.deepStrictEqual(moved(result), []);
			assert.deepStrictEqual(held(result), [
				["pnpm", "12.30.0", "12.31.0", "too-young"],
				["pnpm", "^12.30.0", "12.31.0", "too-young"],
			]);
			const quiet = yield* resolve(found, update({ versions: { pnpm: "12.30.0" } })).pipe(
				Effect.provide(NpmRegistry.layerTest()),
			);
			assert.deepStrictEqual([quiet.moves.length, quiet.edits.length], [0, 0]);
		}),
	);

	it.effect("leaves Biome to the catalog where one holds it, and else writes the manifests", () =>
		Effect.gen(function* () {
			const manifests = [manifest("package.json", dependency("@biomejs/biome", "^2.6.9", "devDependencies"))];
			const operation = update({ versions: { biome: "2.6.11" }, dependencies: { "@biomejs/*": "latest" } });
			const packages = { "@biomejs/biome": { versions: ["2.6.9", "2.6.11", "3.0.0"] } };
			const plain = yield* run(inventory({ manifests }), operation, packages);
			const cataloged = yield* run(inventory({ manifests, catalogBiome: "2.6.9" }), operation, packages);
			assert.deepStrictEqual(moved(plain), [["dependency", "@biomejs/biome", "^2.6.9", "^2.6.11"]]);
			assert.deepStrictEqual(moved(cataloged), []);
		}),
	);

	const configured = inventory({
		configDependencies: [
			{ name: "@a/plugin", specifier: "1.0.0+sha512-abc" },
			{ name: "@b/plugin", specifier: "0.1.0" },
		],
	});
	const plugins = {
		"@a/plugin": { versions: ["1.0.0", "2.0.0"] },
		"@b/plugin": { versions: ["0.1.0", "0.1.4", "0.2.0"] },
	};

	it.effect("moves every config dependency to latest when the plan names none, written bare", () =>
		Effect.gen(function* () {
			const result = yield* run(configured, update(), plugins);
			assert.deepStrictEqual(moved(result), [
				["config-dependency", "@a/plugin", "1.0.0", "2.0.0"],
				["config-dependency", "@b/plugin", "0.1.0", "0.2.0"],
			]);
			assert.deepStrictEqual(result.edits[0], { _tag: "ConfigDependency", name: "@a/plugin", value: "2.0.0" });
		}),
	);

	it.effect("moves a config dependency written with an operator, and writes it bare", () =>
		Effect.gen(function* () {
			const result = yield* run(
				inventory({
					configDependencies: [
						{ name: "@a/plugin", specifier: "^1.0.0" },
						{ name: "@b/plugin", specifier: "~0.1.0+sha512-abc" },
						{ name: "@c/plugin", specifier: ">=1.0.0" },
						{ name: "@d/plugin", specifier: undefined },
					],
				}),
				update(),
				plugins,
			);
			assert.deepStrictEqual(moved(result), [
				["config-dependency", "@a/plugin", "^1.0.0", "2.0.0"],
				["config-dependency", "@b/plugin", "~0.1.0", "0.2.0"],
			]);
			assert.deepStrictEqual(
				result.edits.map((edit) => edit.value),
				["2.0.0", "0.2.0"],
			);
			assert.deepStrictEqual(held(result), [
				["@c/plugin", ">=1.0.0", null, "unsupported-range"],
				["@d/plugin", "?", null, "unsupported-range"],
			]);
		}),
	);

	it.effect("holds a runtime and a pnpm specifier it does not rewrite", () =>
		Effect.gen(function* () {
			const result = yield* run(
				inventory({
					runtimes: [{ name: "node", specifier: ">=26.0.0 <27.0.0", path: ["devEngines", "runtime", "version"] }],
					pnpm: [{ field: "devEngines", specifier: ">=12.0.0", path: ["devEngines", "packageManager", "version"] }],
				}),
				update({ versions: { node: "26.15.0", pnpm: "12.31.0" } }),
			);
			assert.deepStrictEqual([result.moves.length, result.edits.length], [0, 0]);
			assert.deepStrictEqual(held(result), [
				["node", ">=26.0.0 <27.0.0", "26.15.0", "unsupported-range"],
				["pnpm", ">=12.0.0", "12.31.0", "unsupported-range"],
			]);
		}),
	);

	it.effect("holds a peer written with =, and follows the longest step of two sections", () =>
		Effect.gen(function* () {
			const found = one(
				dependency("vitest", "4.2.0"),
				dependency("vitest", "~4.1.0", "devDependencies"),
				dependency("vitest", "^4.0.0", "peerDependencies"),
			);
			const followed = yield* run(
				found,
				update({ dependencies: { vitest: "latest" }, peers: { vitest: "minor" } }),
				vitest,
			);
			assert.deepStrictEqual(
				moved(followed).filter(([kind]) => kind === "peer"),
				[["peer", "vitest", "^4.0.0", "^4.2.0"]],
			);
			const pinned = yield* run(
				peered("=4.1.0"),
				update({ dependencies: { vitest: "latest" }, peers: { vitest: "every" } }),
				vitest,
			);
			assert.deepStrictEqual(held(pinned), [["vitest", "=4.1.0", null, "unsupported-range"]]);
		}),
	);

	it.effect("moves only the config dependencies a map names, and none for an empty map", () =>
		Effect.gen(function* () {
			const named = yield* run(configured, update({ configDependencies: { "@b/plugin": "~0.1.0" } }), plugins);
			const none = yield* run(configured, update({ configDependencies: {} }));
			assert.deepStrictEqual(moved(named), [["config-dependency", "@b/plugin", "0.1.0", "0.1.4"]]);
			assert.deepStrictEqual([none.moves.length, none.held.length], [0, 0]);
		}),
	);

	const peered = (peer: string) =>
		one(dependency("vitest", "4.1.0", "devDependencies"), dependency("vitest", peer, "peerDependencies"));
	const vitest = { vitest: { versions: ["4.1.0", "4.1.2", "4.2.3"] } };
	const peersOf = (peer: string, mode: "every" | "minor", to = "latest") =>
		Effect.map(
			run(peered(peer), update({ dependencies: { vitest: to }, peers: { vitest: mode } }), vitest),
			(result) => [moved(result).filter(([kind]) => kind === "peer"), held(result)] as const,
		);

	it.effect("makes a peer follow a moved dependency, every version or each minor at its .0", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual((yield* peersOf("^4.0.0", "every"))[0], [["peer", "vitest", "^4.0.0", "^4.2.3"]]);
			assert.deepStrictEqual((yield* peersOf("^4.0.0", "minor"))[0], [["peer", "vitest", "^4.0.0", "^4.2.0"]]);
			assert.deepStrictEqual((yield* peersOf("^4.0.0", "minor", "~4.1.0"))[0], []);
			assert.deepStrictEqual((yield* peersOf("^4.5.0", "every"))[0], []);
			assert.deepStrictEqual((yield* peersOf("catalog:", "every"))[0], []);
			const compound = yield* peersOf("^3.0.0 || ^4.0.0", "every");
			assert.deepStrictEqual(compound[0], []);
			assert.deepStrictEqual(
				compound[1].map(([, , , reason]) => reason),
				["unsupported-range"],
			);
		}),
	);

	it.effect("moves no peer without a moved dependency", () =>
		Effect.gen(function* () {
			const result = yield* run(
				one(dependency("vitest", "catalog:", "devDependencies"), dependency("vitest", "^4.0.0", "peerDependencies")),
				update({ dependencies: { vitest: "latest" }, peers: { vitest: "every" } }),
			);
			assert.deepStrictEqual(moved(result), []);
		}),
	);
});

describe("resolve: what cannot be resolved", () => {
	const manifests = [
		manifest(
			"package.json",
			dependency("@private/one", "1.0.0"),
			dependency("missing", "1.0.0"),
			dependency("thing", "1.0.0"),
		),
	];
	const rules = update({ dependencies: { "*": "latest", "@private/*": "latest" } });
	const elsewhere = "https://npm.example.test/";
	const configured = inventory({
		manifests,
		npm: Result.succeed(npmConfig(`@private:registry=${elsewhere}\n`)),
	});

	const registry = NpmRegistry.layerTest({
		...NpmRegistry.makeSeeded(seed({ thing: { versions: ["1.0.0", "1.1.0"] } })),
		versions: (name, target) =>
			target?.registry === elsewhere
				? Effect.fail(new RegistryReadError({ kind: "status", package: name, registry: elsewhere, status: 401 }))
				: NpmRegistry.makeSeeded(seed({ thing: { versions: ["1.0.0", "1.1.0"] } })).versions(name, target),
	});

	it.effect("holds a package whose registry cannot be read, or has no such package, and nothing else", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(Date.parse(NOW));
			const result = yield* resolve(configured, rules).pipe(Effect.provide(registry));
			assert.deepStrictEqual(moved(result), [["dependency", "thing", "1.0.0", "1.1.0"]]);
			assert.deepStrictEqual(held(result), [
				["@private/one", "1.0.0", null, "unreadable"],
				["missing", "1.0.0", null, "not-found"],
			]);
			assert.deepStrictEqual(
				result.failed.map(({ name, reason }) => [name, reason]),
				[
					["@private/one", "unreadable"],
					["missing", "not-found"],
				],
			);
			assert.include(result.failed[0]?.detail, "401");
		}),
	);

	it.effect("reads once more after a transient failure, and only then", () =>
		Effect.gen(function* () {
			const seeded = NpmRegistry.makeSeeded(seed({ thing: { versions: ["1.0.0", "1.1.0"] } }));
			const attempt = (failures: number, failure: { kind: "status" | "transport"; status?: number }) =>
				Effect.gen(function* () {
					let calls = 0;
					const registry = NpmRegistry.layerTest({
						...seeded,
						versions: (name, target) =>
							Effect.suspend(() => {
								calls += 1;
								return calls <= failures
									? Effect.fail(new RegistryReadError({ ...failure, package: name, registry: NPMJS }))
									: seeded.versions(name, target);
							}),
					});
					yield* TestClock.setTime(Date.parse(NOW));
					const fiber = yield* Effect.forkChild(
						resolve(one(dependency("thing", "1.0.0")), update({ dependencies: { thing: "latest" } })).pipe(
							Effect.provide(registry),
						),
					);
					yield* TestClock.adjust("10 seconds");
					const result = yield* Fiber.join(fiber);
					return [calls, result.moves.length];
				});
			assert.deepStrictEqual(yield* attempt(1, { kind: "status", status: 429 }), [2, 1]);
			assert.deepStrictEqual(yield* attempt(1, { kind: "status", status: 503 }), [2, 1]);
			assert.deepStrictEqual(yield* attempt(1, { kind: "transport" }), [2, 1]);
			assert.deepStrictEqual(yield* attempt(2, { kind: "transport" }), [2, 0]);
			for (const status of [401, 403, 404]) {
				assert.deepStrictEqual(yield* attempt(1, { kind: "status", status }), [1, 0], String(status));
			}
		}),
	);

	it.effect("asks no registry when the npm settings could not be read", () =>
		Effect.gen(function* () {
			const result = yield* resolve(inventory({ manifests, npm: Result.fail("bad npmrc") }), rules).pipe(
				Effect.provide(NpmRegistry.layerTest()),
			);
			assert.deepStrictEqual(
				result.held.map((entry) => entry.reason),
				["unreadable", "unreadable", "unreadable"],
			);
		}),
	);

	it.effect("cuts its lists to the contract's bounds and still writes every edit", () =>
		Effect.gen(function* () {
			const names = Array.from({ length: MAX_UPDATE_MOVES + 3 }, (_, index) => `p${index}`);
			const result = yield* run(
				one(...names.map((name) => dependency(name, "1.0.0"))),
				update({ dependencies: { "*": "latest" } }),
				Object.fromEntries(names.map((name) => [name, { versions: ["1.0.0", "1.1.0"] }])),
			);
			assert.strictEqual(result.moves.length, MAX_UPDATE_MOVES);
			assert.strictEqual(result.omitted.moves, 3);
			assert.strictEqual(result.edits.length, MAX_UPDATE_MOVES + 3);
		}),
	);

	it.effect("cleans a specifier the report cannot hold", () =>
		Effect.gen(function* () {
			const long = `>=1.0.0 <2.0.0 || "é"${" || ^3.0.0".repeat(10)}`;
			const result = yield* run(one(dependency("thing", long)), update({ dependencies: { thing: "latest" } }));
			assert.strictEqual(result.held[0]?.current, reportText(long, 64));
			assert.strictEqual(reportText('a"\\é\n', 64), "a????");
			assert.strictEqual(reportText("", 64), "?");
		}),
	);
});
