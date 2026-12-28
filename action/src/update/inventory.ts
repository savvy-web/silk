/**
 * What a repository states, read before anything is installed: where its versions are written, what its manifests
 * depend on, its config dependencies, the release age pnpm would hold it to and its own npm settings.
 *
 * @remarks
 * A repository with no workspace file and no `workspaces` field is one package, its root manifest: the kit finds no
 * workspace there, so it is read directly and no catalogs or hooks are asked for.
 *
 * Nothing here needs an install. The config dependencies' `updateConfig` hooks can set the release age and the
 * catalogs, and the kit reads them from `node_modules/.pnpm-config`, the pnpm store, or a copy it fetches and checks
 * against the lockfile; which of the three it may use is the `ConfigDependencyHooks` layer the caller chose. When
 * the hooks cannot be replayed the inventory says so in `unknown`, takes the age and the excludes from the settings
 * files alone, and takes Biome's catalog from the workspace file and the lockfile: what only a hook sets is then
 * not known, and pnpm enforces its own age at the install.
 *
 * The age is pnpm's: what a setting or a hook sets, and 1,440 minutes when nothing does. The kit's gate answers 0
 * both for a set 0 and for nothing set, so the settings are read beside it.
 *
 * @module update/inventory
 */

import type { NpmConfig } from "@effected/npm";
import { PackageJsonFormat } from "@effected/package-json";
import { PnpmLockDocument, PnpmNpmConfig, PnpmSettings, PnpmWorkspaceFile, ReleaseAgeGate } from "@effected/pnpm";
import { SemVer } from "@effected/semver";
import { WorkspaceCatalogs, WorkspaceDiscovery } from "@effected/workspaces";
import { Data, Effect, FileSystem, Option, Path, Predicate, Result } from "effect";
import { formatUpdateReadFailed } from "../format.js";

/** pnpm's `minimumReleaseAge` when nothing sets one. */
export const DEFAULT_RELEASE_AGE_MINUTES = 1440;

const BIOME = "@biomejs/biome";
const SILK = "@savvy-web/silk";

/** The sections of a manifest an update reads. */
export const DEPENDENCY_SECTIONS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

/** One section of a manifest. */
export type DependencySection = (typeof DEPENDENCY_SECTIONS)[number];

/** One dependency as a manifest states it. */
export interface ManifestDependency {
	readonly section: DependencySection;
	readonly name: string;
	readonly specifier: string;
}

/** A workspace manifest, the root's first. */
export interface Manifest {
	/** Relative to the workspace root. */
	readonly file: string;
	readonly dependencies: ReadonlyArray<ManifestDependency>;
}

/** A runtime the root manifest's `devEngines.runtime` declares with a version. */
export interface RuntimeEntry {
	readonly name: string;
	readonly specifier: string;
	/** Where the version is in the root manifest. */
	readonly path: ReadonlyArray<string | number>;
}

/** A place the root manifest states the pnpm version. */
export interface PnpmEntry {
	readonly field: "devEngines" | "packageManager";
	/** The version as written, a range operator and an integrity suffix included. */
	readonly specifier: string;
	readonly path: ReadonlyArray<string | number>;
}

/** One entry of `configDependencies`. */
export interface ConfigDependency {
	readonly name: string;
	/** `undefined` when the entry is not text. */
	readonly specifier: string | undefined;
}

/** The release age an update holds npm versions to. */
export interface ReleaseAge {
	readonly minutes: number;
	/** `minimumReleaseAgeExclude`: names, patterns and `name@version` entries. */
	readonly exclude: ReadonlyArray<string>;
	/** pnpm's `minimumReleaseAgeIgnoreMissingTime`: a package whose registry states no time passes. */
	readonly ignoreMissingTime: boolean;
}

/** A part that could not be read without an install, or at all, and why in words for the log. */
export interface Unknown {
	readonly part: "config-dependency-hooks" | "npm-settings";
	readonly detail: string;
}

/** What a repository states. */
export interface Inventory {
	readonly manifests: ReadonlyArray<Manifest>;
	readonly runtimes: ReadonlyArray<RuntimeEntry>;
	readonly pnpm: ReadonlyArray<PnpmEntry>;
	readonly configDependencies: ReadonlyArray<ConfigDependency>;
	readonly releaseAge: ReleaseAge;
	/** The registry and the credential of each scope, or why they are not known. */
	readonly npm: Result.Result<NpmConfig, string>;
	/** The specifier a catalog gives `@biomejs/biome`, when one holds it. */
	readonly catalogBiome: string | undefined;
	/** The `@savvy-web/silk` the repository has: its own package, or what the lockfile's root importer resolved. */
	readonly silkVersion: string | undefined;
	/** Whether the root has a `.changeset` directory. */
	readonly hasChangesets: boolean;
	readonly unknown: ReadonlyArray<Unknown>;
}

/** A file every part of an update rests on could not be read. */
export class InventoryError extends Data.TaggedError("InventoryError")<{
	readonly reason: "manifests" | "workspace" | "settings";
	readonly message: string;
}> {}

/** The host's facts pnpm's settings are read with. */
export interface InventoryOptions {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly platform: string;
}

const failedAs = (reason: InventoryError["reason"]) => (cause: { readonly message: string }) =>
	new InventoryError({ reason, message: formatUpdateReadFailed(reason, cause.message) });

const entriesOf = (value: unknown): ReadonlyArray<readonly [index: number | undefined, entry: unknown]> =>
	Array.isArray(value) ? value.map((entry, index) => [index, entry] as const) : [[undefined, value] as const];

/** Each `devEngines.<key>` entry with a name and a version, object or list. */
const devEngines = (manifest: Readonly<Record<string, unknown>>, key: "runtime" | "packageManager") => {
	const engines = manifest.devEngines;
	if (!Predicate.isObject(engines)) return [];
	return entriesOf(engines[key]).flatMap(([index, entry]) =>
		Predicate.isObject(entry) && typeof entry.name === "string" && typeof entry.version === "string"
			? [
					{
						name: entry.name,
						specifier: entry.version,
						path: ["devEngines", key, ...(index === undefined ? [] : [index]), "version"],
					},
				]
			: [],
	);
};

const pnpmEntries = (root: Readonly<Record<string, unknown>>): ReadonlyArray<PnpmEntry> => {
	const pinned = typeof root.packageManager === "string" ? /^pnpm@(.+)$/.exec(root.packageManager)?.[1] : undefined;
	return [
		...devEngines(root, "packageManager")
			.filter((entry) => entry.name === "pnpm")
			.map(({ specifier, path }) => ({ field: "devEngines" as const, specifier, path })),
		...(pinned === undefined
			? []
			: [{ field: "packageManager" as const, specifier: pinned, path: ["packageManager"] }]),
	];
};

const manifestOf = (file: string, sections: Readonly<Partial<Record<DependencySection, unknown>>>): Manifest => ({
	file,
	dependencies: DEPENDENCY_SECTIONS.flatMap((section) => {
		const entries = sections[section];
		return Predicate.isObject(entries)
			? Object.entries(entries).flatMap(([name, specifier]) =>
					typeof specifier === "string" ? [{ section, name, specifier }] : [],
				)
			: [];
	}),
});

const biomeOf = (catalogs: unknown): string | undefined => {
	if (!Predicate.isObject(catalogs)) return undefined;
	for (const name of ["default", ...Object.keys(catalogs).sort()]) {
		const entries = catalogs[name];
		if (!Predicate.isObject(entries)) continue;
		const entry = entries[BIOME];
		if (typeof entry === "string") return entry;
		if (Predicate.isObject(entry) && typeof entry.specifier === "string") return entry.specifier;
	}
	return undefined;
};

/** A version the lockfile resolved, without the peers pnpm appends to it. */
const resolvedVersion = (version: string | undefined): string | undefined => {
	const bare = version?.replace(/\(.*$/, "");
	return bare !== undefined && SemVer.isValid(bare) ? bare : undefined;
};

const optionalText = (file: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined;
	});

/**
 * Read the repository at `root`, which `WorkspaceDiscovery` and `WorkspaceCatalogs` are bound to.
 */
export const readInventory = (
	root: string,
	options: InventoryOptions,
): Effect.Effect<
	Inventory,
	InventoryError,
	FileSystem.FileSystem | Path.Path | WorkspaceDiscovery | WorkspaceCatalogs
> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const discovery = yield* WorkspaceDiscovery;
		const catalogs = yield* WorkspaceCatalogs;
		const unknown: Array<Unknown> = [];

		const workspaceText = yield* optionalText(path.join(root, "pnpm-workspace.yaml")).pipe(
			Effect.mapError(failedAs("workspace")),
		);
		const workspace =
			workspaceText === undefined
				? undefined
				: (yield* PnpmWorkspaceFile.parse(workspaceText).pipe(Effect.mapError(failedAs("workspace")))).value;
		const rootManifest = yield* fs
			.readFileString(path.join(root, "package.json"))
			.pipe(Effect.flatMap(PackageJsonFormat.parseObject), Effect.mapError(failedAs("manifests")));
		const isWorkspace = workspaceText !== undefined || rootManifest.workspaces !== undefined;
		const packages = isWorkspace ? yield* discovery.listPackages().pipe(Effect.mapError(failedAs("manifests"))) : [];

		const declared = workspace?.configDependencies;
		const configDependencies = Predicate.isObject(declared)
			? Object.entries(declared).map(([name, specifier]) => ({
					name,
					specifier: typeof specifier === "string" ? specifier : undefined,
				}))
			: [];

		const home = options.env.HOME;
		const settingsOptions = {
			cwd: root,
			env: options.env,
			platform: options.platform,
			...(home === undefined ? {} : { home }),
		};
		const settings = yield* PnpmSettings.load(settingsOptions).pipe(Effect.mapError(failedAs("settings")));
		const npm = yield* PnpmNpmConfig.load(settingsOptions).pipe(
			Effect.map((config) => Result.succeed(config)),
			Effect.catch((error) => {
				unknown.push({ part: "npm-settings", detail: error.message });
				return Effect.succeed(Result.fail(error.message));
			}),
		);

		const lockText = yield* optionalText(path.join(root, "pnpm-lock.yaml")).pipe(Effect.orElseSucceed(() => undefined));
		const lockfile =
			lockText === undefined
				? Option.none<PnpmLockDocument>()
				: yield* PnpmLockDocument.parse(lockText).pipe(Effect.option);

		// Only a workspace has catalogs and config dependencies to replay.
		const replayed = isWorkspace
			? yield* Effect.all({ set: catalogs.set(), gate: catalogs.releaseAgeGate() }).pipe(
					Effect.map(Option.some),
					Effect.catch((error) => {
						unknown.push({ part: "config-dependency-hooks", detail: error.message });
						return Effect.succeedNone;
					}),
				)
			: Option.none();
		const gate = Option.match(replayed, { onNone: () => ReleaseAgeGate.combine(), onSome: (read) => read.gate });
		const catalogBiome = Option.match(replayed, {
			onSome: (read) => biomeOf(read.set.entries),
			onNone: () =>
				biomeOf({
					default: workspace?.catalog,
					...(Predicate.isObject(workspace?.catalogs) ? workspace.catalogs : {}),
				}) ?? biomeOf(Option.getOrUndefined(lockfile)?.catalogs),
		});

		const explicit = settings.minimumReleaseAge;
		const minutes =
			gate.ageMinutes > 0 || Option.isSome(explicit)
				? Math.max(
						gate.ageMinutes,
						Option.getOrElse(explicit, () => 0),
					)
				: DEFAULT_RELEASE_AGE_MINUTES;

		const own = packages.find((pkg) => pkg.name === SILK)?.version;
		const importer = Option.getOrUndefined(lockfile)?.importers["."];
		const silkVersion =
			own ?? resolvedVersion((importer?.devDependencies?.[SILK] ?? importer?.dependencies?.[SILK])?.version);

		return {
			manifests: isWorkspace
				? packages.map((pkg) =>
						manifestOf(pkg.relativePath === "." ? "package.json" : `${pkg.relativePath}/package.json`, pkg),
					)
				: [manifestOf("package.json", rootManifest)],
			runtimes: devEngines(rootManifest, "runtime"),
			pnpm: pnpmEntries(rootManifest),
			configDependencies,
			releaseAge: {
				minutes,
				exclude: [...new Set([...settings.minimumReleaseAgeExclude, ...gate.exclude])],
				ignoreMissingTime: Option.getOrElse(settings.getBoolean("minimumReleaseAgeIgnoreMissingTime"), () => true),
			},
			npm,
			catalogBiome,
			silkVersion,
			hasChangesets: yield* fs.exists(path.join(root, ".changeset")).pipe(Effect.orElseSucceed(() => false)),
			unknown,
		};
	});
