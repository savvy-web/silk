/**
 * The doubles of an update's read, resolve and write: a repository on a memfs volume, the kit's workspace services
 * over it, and hooks that answer what a case says.
 *
 * Helper code only: files here are not tests.
 */

import { MemoryFileSystem } from "@effected/memfs";
import type { RegistrySeed } from "@effected/npm";
import { CatalogAssemblyError, NpmConfig } from "@effected/npm";
import { PackageJsonFile } from "@effected/package-json";
import {
	ConfigDependencyHooks,
	LockfileReader,
	PackageManagerDetector,
	WorkspaceCatalogs,
	WorkspaceDiscovery,
	WorkspaceRoot,
} from "@effected/workspaces";
import { UpdateOperation } from "@savvy-web/sdk/plan";
import { Effect, FileSystem, Layer, Result } from "effect";
import type { Inventory } from "../../src/update/inventory.js";

/** What the config dependencies' hooks add, or `"broken"` when they cannot be replayed. */
export type Hooks =
	| "broken"
	| {
			readonly ageMinutes?: number;
			readonly exclude?: ReadonlyArray<string>;
			readonly catalogs?: Record<string, Record<string, string>>;
	  };

const hooksLayer = (hooks: Hooks) =>
	Layer.succeed(ConfigDependencyHooks, {
		inject: (_root, _configDependencies, seed, rules) =>
			hooks === "broken"
				? Effect.fail(new CatalogAssemblyError({ source: "hooks", path: "a-plugin", cause: new Error("not on disk") }))
				: Effect.succeed({
						catalogs: { ...seed, ...hooks.catalogs },
						releaseAge: {
							...(hooks.ageMinutes === undefined ? {} : { ageMinutes: hooks.ageMinutes }),
							...(hooks.exclude === undefined ? {} : { exclude: hooks.exclude }),
						},
						peerDependencyRules: rules,
						replays: {},
					}),
	} as ConfigDependencyHooks["Service"]);

/** The services `readInventory` and `apply` ask for, over a volume holding `files`, rooted at `/repo`. */
export const repository = (files: Readonly<Record<string, string>>, hooks: Hooks = {}) => {
	const volume = MemoryFileSystem.layerWithPath({ ...files });
	const roots = WorkspaceRoot.layer;
	const discovery = WorkspaceDiscovery.layer({ cwd: "/repo" }).pipe(Layer.provide(roots));
	const lockfiles = LockfileReader.layer({ cwd: "/repo" }).pipe(
		Layer.provide(roots),
		Layer.provide(PackageManagerDetector.layer),
		Layer.provide(discovery),
	);
	const catalogs = WorkspaceCatalogs.layerWithHooks(hooksLayer(hooks), { cwd: "/repo" }).pipe(
		Layer.provide(roots),
		Layer.provide(lockfiles),
	);
	return Layer.mergeAll(discovery, catalogs, PackageJsonFile.layer).pipe(Layer.provideMerge(volume));
};

/** Every file of `files` as the volume now holds it. */
export const contents = (files: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const read: Record<string, string> = {};
		for (const file of Object.keys(files)) read[file] = yield* fs.readFileString(file);
		return read;
	});

export const NPMJS = "https://registry.npmjs.org";

export const npmConfig = (text = "") =>
	Result.getOrThrow(NpmConfig.fromSourcesResult([{ text }], {}, { npmEnvironment: false }));

/** An inventory with nothing in it, over which a case states what it has. */
export const inventory = (partial: Partial<Inventory> = {}): Inventory => ({
	manifests: [],
	runtimes: [],
	pnpm: [],
	configDependencies: [],
	releaseAge: { minutes: 1440, exclude: [], ignoreMissingTime: true },
	npm: Result.succeed(npmConfig()),
	catalogBiome: undefined,
	silkVersion: undefined,
	unknown: [],
	...partial,
});

export const update = (partial: Partial<ConstructorParameters<typeof UpdateOperation>[0]> = {}) =>
	new UpdateOperation({
		kind: "update",
		id: "update",
		name: "Update",
		repository: "savvy-web/silk",
		versions: {},
		...partial,
	});

/** The time every case is run at. */
export const NOW = "2026-12-28T12:00:00.000Z";
const OLD = "2026-12-01T00:00:00.000Z";
const HOUR = 3_600_000;

/** One package of a seeded registry: each version old, or an hour old at `now` when it is named in `young`. */
export interface Seeded {
	readonly versions: ReadonlyArray<string>;
	readonly young?: ReadonlyArray<string>;
	/** The time `young` is an hour before, {@link NOW} when not given. A case on the live clock gives the real time. */
	readonly now?: number;
	/** The `latest` tag, the last of `versions` when not given. */
	readonly latest?: string;
}

/** A seed holding `packages` on the public registry, or on `registry`. */
export const seed = (packages: Readonly<Record<string, Seeded>>, registry = NPMJS): RegistrySeed => ({
	registries: {
		[registry]: Object.fromEntries(
			Object.entries(packages).map(([name, { versions, young, now }]) => [
				name,
				Object.fromEntries(
					versions.map((version) => [
						version,
						{
							publishedAt: young?.includes(version) ? new Date((now ?? Date.parse(NOW)) - HOUR).toISOString() : OLD,
						},
					]),
				),
			]),
		),
	},
	distTags: Object.fromEntries(
		Object.entries(packages).map(([name, { versions, latest }]) => [
			name,
			{ latest: latest ?? (versions[versions.length - 1] as string) },
		]),
	),
});
