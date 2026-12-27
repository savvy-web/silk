/**
 * Packs the packages of a release and makes the files and the index of it.
 *
 * @remarks
 * For each package the build's `dist/prod/targets.json` says which byte groups it has and which registries each goes
 * to. Each group is packed once, with the npm the plan pins (`operations/npm-child.ts`), into the runner's temp
 * directory, and gets the release's files under one stem, `<npm's file name without .tgz>.<group>`: the tarball, a
 * CycloneDX SBOM, the API model and the documentation bundle (`meta/`, with the SBOM and a pointer to it), the last
 * two only when the build made them. Nothing under the workspace is written.
 *
 * The SBOM is made from the built manifest alone, with no time and no network, so the same build gives the same bytes.
 *
 * A package that cannot be packed is an answer, not a failure of this effect: every package is worked through, each
 * gets an outcome with a closed reason, and there is an index only when all of them are packed. The effect fails only
 * when packing could not be attempted: the pinned npm or a temporary directory.
 *
 * A dependency is a package of this release when the plan names it, and another package of the repository when any
 * section of the package's own manifest declares it with the `workspace:` protocol; that one's version is read from
 * where the install linked it. A peer dependency orders the release only where it closes no circle, a required one
 * before an optional one, and each left out is logged (`order.ts`).
 *
 * @module artifacts/packages
 */

import { Run } from "@effected/commands";
import { Hash } from "@effected/crypto";
import type { PackageManagerInstaller } from "@effected/github-actions";
import { WorkflowCommand } from "@effected/github-actions";
import { NpmExecutor, NpmRegistry, classifyRegistry } from "@effected/npm";
import { Package, Sbom, SbomMetadataSource } from "@effected/sbom";
import type { TargetBinding } from "@savvy-web/silk-core";
import {
	decodeTargetsBinding,
	isTargetsMap,
	provenanceForRegistry,
	receivesRelease,
	releaseChannelOf,
} from "@savvy-web/silk-core";
import type { Scope } from "effect";
import { Cache, Console, Data, Effect, FileSystem, Option, Path, Result, Schedule, Schema } from "effect";
import type { Digest } from "effect/crypto";
import type { ChildProcessSpawner } from "effect/process";
import { ChildProcess } from "effect/process";
import { PackagesIdentity } from "../contract/identity.js";
import { IndexedPackage, PackagesDocument } from "../contract/packages.js";
import type { PackagesSource, PackagesSourcePackage } from "../contract/plan.js";
import type { PackReason } from "../contract/result.js";
import { PackageOutcome } from "../contract/result.js";
import {
	formatDocumentationUnpointed,
	formatNpmOutput,
	formatPackageNotPacked,
	formatPackagePacked,
	formatPackingError,
	formatPackingUnwritable,
	formatPeerLeftOut,
	formatPinnedNpmUnavailable,
	formatPublishConfigTag,
} from "../format.js";
import { pinnedPublish } from "../operations/npm-child.js";
import type { Seen } from "../publish/decide.js";
import { read } from "../publish/read.js";
import type { Host } from "../setup/host.js";
import { installPackageManager } from "../setup/package-manager.js";
import type { InstalledRuntime } from "../setup/runtimes.js";
import type { ChangesOptions } from "./changes.js";
import { ArtifactStepError } from "./changes.js";
import { releaseOrder } from "./order.js";

/** The most bytes the files of all packages may be, which a dry run checks: what a bot carries to GitHub releases. */
export const MAX_RELEASE_BYTES = 40_000_000;

/** What packing runs against: the repository, and what setup installed. */
export interface PackContext extends ChangesOptions {
	readonly host: Host;
	readonly runtimes: ReadonlyArray<InstalledRuntime>;
}

/** What packing made. */
export interface Packed {
	/** The index; absent when a package was not packed. */
	readonly document?: PackagesDocument;
	/** The directory that holds every file the index names, removed with the enclosing scope. */
	readonly directory: string;
	/** One per package of the source, in its order. */
	readonly outcomes: ReadonlyArray<PackageOutcome>;
}

/** Why one package is not packed. */
class NotPacked extends Data.TaggedError("NotPacked")<{ readonly reason: PackReason }> {}

const notPacked = (reason: PackReason) => new NotPacked({ reason });

const Dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));

/** What is read of a manifest, the repository's or a build's. */
const Manifest = Schema.Struct({
	name: Schema.String,
	version: Schema.String,
	private: Schema.optionalKey(Schema.Unknown),
	publishConfig: Schema.optionalKey(Schema.Unknown),
	dependencies: Dependencies,
	optionalDependencies: Dependencies,
	peerDependencies: Dependencies,
	peerDependenciesMeta: Schema.optionalKey(Schema.Unknown),
	devDependencies: Dependencies,
});

type Manifest = typeof Manifest.Type;

const JsonValue = Schema.fromJsonString(Schema.Unknown);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** A manifest and the JSON it was read from. */
const readManifest = (file: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const json = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeEffect(JsonValue)));
		return { json, manifest: yield* Schema.decodeUnknownEffect(Manifest)(json) };
	});

/** The value of an object's key, `undefined` for anything that is not an object. */
const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>)[key] : undefined;

/** What the repository's manifest declares for the target `id`. */
const declaredTarget = (manifest: Manifest, id: string): unknown => {
	const targets = field(manifest.publishConfig, "targets");
	return isTargetsMap(targets) ? targets[id] : undefined;
};

/** A registry target that takes this version, with the group whose bytes it gets. */
interface Bound {
	readonly target: TargetBinding;
	readonly directory: string;
	readonly built: { readonly json: unknown; readonly manifest: Manifest };
}

/** The targets of a package's build that take `version`, each with its built manifest. */
const boundTargets = (directory: string, source: Manifest, version: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const unbuilt = Effect.mapError(() => notPacked("not-built"));
		const binding = yield* fs
			.readFileString(path.join(directory, "dist/prod/targets.json"))
			.pipe(Effect.flatMap(decodeTargetsBinding), unbuilt);
		const bound: Array<Bound> = [];
		for (const target of binding.targets) {
			const releases = yield* releaseChannelOf(
				source.name,
				target.id,
				target.releases ?? field(declaredTarget(source, target.id), "releases"),
			).pipe(unbuilt);
			if (!receivesRelease(releases, version)) continue;
			const group = binding.groups.find((candidate) => candidate.id === target.group);
			if (group === undefined) return yield* Effect.fail(notPacked("not-built"));
			const groupDirectory = path.join(directory, group.dir);
			const built = yield* readManifest(path.join(groupDirectory, "package.json")).pipe(unbuilt);
			// A private build is not published, whatever the binding says.
			if (built.manifest.private === true) continue;
			// Any tag named there turns off npm's refusal to move `latest` to a lower version, `latest` itself included.
			if (field(built.manifest.publishConfig, "tag") !== undefined) {
				yield* Effect.logWarning(formatPublishConfigTag(source.name));
				return yield* Effect.fail(notPacked("not-packed"));
			}
			bound.push({ target, directory: groupDirectory, built });
		}
		if (bound.length === 0) return yield* Effect.fail(notPacked("no-target"));
		if (bound.some(({ built }) => built.manifest.version !== version)) {
			return yield* Effect.fail(notPacked("version-differs"));
		}
		return bound;
	});

/** The SBOM of a built package: its manifest and what it depends on. */
const sbomOf = (built: Bound["built"]) =>
	Effect.gen(function* () {
		const { manifest } = built;
		// A manifest the kit's package model refuses still gets a component, from its name and version.
		const root = yield* Package.decode(built.json).pipe(
			Effect.map((pkg) => SbomMetadataSource.rootComponent(pkg)),
			Effect.orElseSucceed(() => SbomMetadataSource.componentFor({ name: manifest.name, version: manifest.version })),
		);
		const components = Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies }).map(
			([name, version]) => SbomMetadataSource.componentFor({ name, version }),
		);
		return Sbom.generate({ root, components });
	});

/**
 * Copies `meta/` into `scratch` with the SBOM in it and a pointer to the SBOM in the bundle's manifest, and writes it as
 * a gzip tarball whose one top-level entry is `meta/`.
 */
const documentationArchive = (arrangement: {
	readonly name: string;
	readonly meta: string;
	readonly scratch: string;
	readonly sbom: { readonly file: string; readonly name: string };
	readonly out: string;
}) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const staged = path.join(arrangement.scratch, "meta");
		yield* fs.copy(arrangement.meta, staged);
		yield* fs.copyFile(arrangement.sbom.file, path.join(staged, arrangement.sbom.name));
		// The manifest `effected package build` writes, or the older name when that is the only one there.
		const current = path.join(staged, "bundle.json");
		const legacy = path.join(staged, "tsdoctor.json");
		const manifest = !(yield* fs.exists(current)) && (yield* fs.exists(legacy)) ? legacy : current;
		const existing = (yield* fs.exists(manifest))
			? yield* fs.readFileString(manifest).pipe(Effect.flatMap(Schema.decodeEffect(JsonObject)), Effect.option)
			: Option.some<Readonly<Record<string, unknown>>>({ spec: 1 });
		if (Option.isNone(existing)) {
			yield* Effect.logWarning(formatDocumentationUnpointed(arrangement.name));
		} else {
			const pointed = { ...existing.value, sbom: { path: arrangement.sbom.name, format: "cyclonedx-json" } };
			yield* fs.writeFileString(manifest, `${JSON.stringify(pointed, null, 2)}\n`);
		}
		yield* Run.text(ChildProcess.make("tar", ["-czf", arrangement.out, "-C", arrangement.scratch, "meta"]));
	});

/** The packages of the repository a package needs and the release does not carry, at the version installed. */
const requirements = (names: ReadonlyArray<string>, source: Manifest, directory: string, workspace: string) =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		// Any section: a peer range beside a `workspace:` development dependency is the common shape of a sibling.
		const sections = [
			source.dependencies,
			source.optionalDependencies,
			source.peerDependencies,
			source.devDependencies,
		];
		return yield* Effect.forEach(
			names.filter((name) => sections.some((section) => section?.[name]?.startsWith("workspace:"))),
			(name) =>
				readManifest(path.join(directory, "node_modules", name, "package.json")).pipe(
					Effect.catch(() => readManifest(path.join(workspace, "node_modules", name, "package.json"))),
					Effect.map(({ manifest }) => ({ name, version: manifest.version })),
					Effect.mapError(() => notPacked("not-built")),
				),
		);
	});

/** Packs one package into `files` and answers its index entry. */
const packOne = (
	wanted: PackagesSourcePackage,
	arrangement: {
		readonly workspace: string;
		readonly files: string;
		readonly scratch: string;
		readonly release: ReadonlySet<string>;
		readonly publish: Effect.Success<ReturnType<typeof pinnedPublish>>["publish"];
	},
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const { name, version } = wanted;
		const directory = path.join(arrangement.workspace, wanted.path);
		const source = yield* readManifest(path.join(directory, "package.json")).pipe(
			Effect.map(({ manifest }) => manifest),
			Effect.mapError(() => notPacked("version-differs")),
		);
		if (source.name !== name || source.version !== version) {
			return yield* Effect.fail(notPacked("version-differs"));
		}
		const bound = yield* boundTargets(directory, source, version);
		const unscoped = name.slice(name.indexOf("/") + 1);
		const access = field(source.publishConfig, "access") === "restricted" ? "restricted" : "public";

		const fileOf = (file: string) =>
			Effect.gen(function* () {
				const bytes = yield* fs.readFile(path.join(arrangement.files, file));
				const sha256 = yield* Hash.digest({ algorithm: "SHA-256", message: bytes, encoding: "hex" });
				return { file, sha256, size: bytes.length };
			});

		const packGroup = (group: Bound, scratch: string) =>
			Effect.gen(function* () {
				const out = path.join(scratch, "out");
				yield* fs.makeDirectory(out, { recursive: true });
				const tarball = yield* arrangement.publish
					.pack(out, {
						executor: NpmExecutor.ambient.withExtraArgs([group.directory, "--pack-destination", out]),
					})
					// Printed past Effect's log, which a span records: see `steps/publish.ts`.
					.pipe(
						Effect.tapError((error) =>
							Console.log(WorkflowCommand.warning(formatNpmOutput(name, error.output ?? error.messageWithOutput()))),
						),
					);
				const { integrity } = tarball;
				if (integrity === undefined) return yield* Effect.fail(notPacked("not-packed"));
				const stem = `${path.basename(tarball.tarballPath).replace(/\.tgz$/u, "")}.${group.target.group}`;
				const file = (suffix: string) => path.join(arrangement.files, `${stem}${suffix}`);
				yield* fs.rename(tarball.tarballPath, file(".tgz"));
				const made = [`${stem}.tgz`, `${stem}.sbom.json`];
				yield* Sbom.write(yield* sbomOf(group.built), file(".sbom.json"));
				const meta = path.join(path.dirname(group.directory), "meta");
				if (yield* fs.exists(meta)) {
					const api = path.join(meta, `${unscoped}.api.json`);
					if (yield* fs.exists(api)) {
						yield* fs.copyFile(api, file(".api.json"));
						made.push(`${stem}.api.json`);
					}
					yield* documentationArchive({
						name,
						meta,
						scratch,
						sbom: { file: file(".sbom.json"), name: `${unscoped}.sbom.json` },
						out: file(".meta.tgz"),
					});
					made.push(`${stem}.meta.tgz`);
				}
				const files = yield* Effect.forEach(made, fileOf);
				return { name: tarball.name, integrity, file: `${stem}.tgz`, sha256: tarball.sha256Hex, files };
			});

		// Once per byte group, however many registries are bound to it.
		const groups = new Map<string, Effect.Success<ReturnType<typeof packGroup>>>();
		for (const each of bound) {
			const id = each.target.group;
			if (groups.has(id)) continue;
			groups.set(id, yield* packGroup(each, path.join(arrangement.scratch, String(groups.size))));
		}

		const namesIn = (sections: (manifest: Manifest) => ReadonlyArray<Manifest["dependencies"]>) =>
			new Set(
				bound
					.flatMap(({ built: { manifest } }) => sections(manifest).flatMap((section) => Object.keys(section ?? {})))
					.filter((dependency) => dependency !== name),
			);
		const hard = namesIn((manifest) => [manifest.dependencies, manifest.optionalDependencies]);
		const peers = namesIn((manifest) => [manifest.peerDependencies]);
		// Required in any group's build is required.
		const required = new Set(
			bound.flatMap(({ built: { manifest } }) =>
				Object.keys(manifest.peerDependencies ?? {}).filter(
					(peer) => field(field(manifest.peerDependenciesMeta, peer), "optional") !== true,
				),
			),
		);
		// Nothing needs an optional peer.
		const others = [...new Set([...hard, ...required])].filter(
			(dependency) => dependency !== name && !arrangement.release.has(dependency),
		);

		const targets = bound.flatMap(({ target }) => {
			const group = groups.get(target.group);
			return group === undefined
				? []
				: [
						{
							name: group.name,
							registry: target.registry,
							access,
							provenance:
								target.provenance ??
								field(declaredTarget(source, target.id), "provenance") ??
								provenanceForRegistry(target.registry),
							file: group.file,
							sha256: group.sha256,
							integrity: group.integrity,
						},
					];
		});
		// What the index cannot hold, such as two byte groups for one registry, is not packed.
		const entry = yield* Schema.decodeUnknownEffect(IndexedPackage)({
			name,
			version,
			// The peers kept are added once every package is packed (`releaseOrder`).
			dependsOn: [...hard].filter((dependency) => arrangement.release.has(dependency)),
			requires: yield* requirements(others, source, directory, arrangement.workspace),
			targets,
			files: [...groups.values()].flatMap((group) => group.files),
		});
		const released = [...peers].filter((dependency) => arrangement.release.has(dependency));
		return {
			entry,
			peers: released.filter((peer) => required.has(peer)),
			optionalPeers: released.filter((peer) => !required.has(peer)),
		};
	});

/** Why a dry run refuses a packed package, from what each of its registries answers; `undefined` when none does. */
const refusedByRegistry = (entry: IndexedPackage) =>
	Effect.gen(function* () {
		const registry = yield* NpmRegistry;
		for (const target of entry.targets) {
			const read = yield* Effect.result(
				registry.versions(target.name, { registry: target.registry }).pipe(
					Effect.timeout("30 seconds"),
					// Three tries: a registry that cannot be read is never taken for one that does not have the package.
					Effect.retry({ times: 2, schedule: Schedule.exponential("500 millis") }),
				),
			);
			if (Result.isFailure(read)) return "registry-unreadable" as const;
			if (Option.isNone(read.success)) {
				// Only npm's own registry cannot take a name's first version from a publish of this kind.
				if (classifyRegistry(target.registry) === "npm") return "never-published" as const;
			} else if (read.success.value.includes(entry.version)) {
				return "already-published" as const;
			}
		}
		return undefined;
	});

/** One version of one package on one registry. */
interface Lookup {
	readonly name: string;
	readonly version: string;
	readonly registry: string;
}

/**
 * Why a dry run refuses a package for what it requires: each of its registries is asked for each required version, as a
 * publish asks before it sends the package; `undefined` when all have them all. `seen` answers a version once a run.
 */
const unmetRequirement = (entry: IndexedPackage, seen: Cache.Cache<Lookup, Seen>) =>
	Effect.gen(function* () {
		for (const { registry } of entry.targets) {
			for (const { name, version } of entry.requires) {
				const found = yield* Cache.get(seen, { name, version, registry });
				if (found._tag === "Absent") return "dependency-missing" as const;
				if (found._tag === "Unreadable") return "registry-unreadable" as const;
			}
		}
		return undefined;
	});

/**
 * Packs every package of `source`, and in a dry run also asks each registry and checks the size. See the module doc.
 */
export const packPackages = (
	source: PackagesSource,
	context: PackContext,
): Effect.Effect<
	Packed,
	ArtifactStepError,
	| ChildProcessSpawner.ChildProcessSpawner
	| Digest.Digest
	| FileSystem.FileSystem
	| NpmRegistry
	| PackageManagerInstaller
	| Path.Path
	| Scope.Scope
> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const unwritten = () => new ArtifactStepError({ reason: "write", message: formatPackingUnwritable() });
		const root = yield* fs
			.makeTempDirectoryScoped({ directory: context.tempDirectory, prefix: "silk-packages-" })
			.pipe(Effect.mapError(unwritten));
		const files = `${root}/files`;
		yield* fs.makeDirectory(files).pipe(Effect.mapError(unwritten));

		const manager = yield* installPackageManager(
			{ name: "npm", ...source.npm },
			context.runtimes,
			context.host,
			context.environment,
			context.tempDirectory,
		).pipe(
			Effect.mapError(
				(error) => new ArtifactStepError({ reason: "npm", message: formatPinnedNpmUnavailable(error.message) }),
			),
		);
		const { publish } = yield* pinnedPublish({
			tempDirectory: root,
			environment: context.environment,
			os: context.os,
			pathPrepends: [...Option.toArray(manager.binDir), ...context.runtimes.map((runtime) => runtime.binDir)],
		}).pipe(Effect.mapError(unwritten));

		const release = new Set(source.packages.map((each) => each.name));
		const results = yield* Effect.forEach(source.packages, (wanted, at) =>
			packOne(wanted, { workspace: context.workspace, files, scratch: `${root}/pack-${at}`, release, publish }).pipe(
				// Every failure of one package is its own outcome; the next is still packed.
				Effect.catch((error) =>
					Effect.gen(function* () {
						if (error._tag === "NotPacked") return yield* Effect.fail(error.reason);
						// The log says what happened; the result only that the package was not packed.
						yield* Effect.logWarning(formatPackingError(wanted.name, error.message));
						return yield* Effect.fail("not-packed" as const);
					}),
				),
				Effect.result,
				Effect.map((packed) => ({ wanted, packed })),
			),
		);

		const order = releaseOrder(
			results.map(({ wanted, packed }) => ({
				name: wanted.name,
				dependsOn: Result.isSuccess(packed) ? packed.success.entry.dependsOn : [],
				peers: Result.isSuccess(packed) ? packed.success.peers : [],
				optionalPeers: Result.isSuccess(packed) ? packed.success.optionalPeers : [],
			})),
		);
		const circle = new Set(Result.isFailure(order) ? order.failure.cycle : []);
		const size = results
			.flatMap(({ packed }) => (Result.isSuccess(packed) ? packed.success.entry.files : []))
			.reduce((total, file) => total + file.size, 0);
		const tooLarge = source.dryRun === true && size > MAX_RELEASE_BYTES;

		const seen = yield* Cache.make({
			capacity: Number.POSITIVE_INFINITY,
			lookup: ({ name, version, registry }: Lookup) => read(name, version, registry),
		});
		/** Why a package that packed is refused all the same, the first that applies. */
		const refusal = (entry: IndexedPackage) =>
			Effect.gen(function* () {
				if (circle.has(entry.name)) return "cycle" as const;
				if (source.dryRun !== true) return undefined;
				const answered = yield* refusedByRegistry(entry);
				if (answered !== undefined) return answered;
				return tooLarge ? ("too-large" as const) : yield* unmetRequirement(entry, seen);
			});
		const judged = yield* Effect.forEach(
			results,
			({ wanted, packed }) =>
				Effect.gen(function* () {
					const reason: PackReason | undefined = Result.isSuccess(packed)
						? yield* refusal(packed.success.entry)
						: packed.failure;
					return { wanted, packed, reason };
				}),
			{ concurrency: 4 },
		);

		const outcomes: Array<PackageOutcome> = [];
		const entries: Array<IndexedPackage> = [];
		for (const { wanted, packed, reason } of judged) {
			const { name, version } = wanted;
			if (reason === undefined && Result.isSuccess(packed)) {
				const { entry } = packed.success;
				entries.push(entry);
				yield* Effect.logInfo(formatPackagePacked(name, version, entry.files));
				outcomes.push(new PackageOutcome({ name, version, conclusion: "packed" }));
			} else if (reason !== undefined) {
				yield* Effect.logWarning(formatPackageNotPacked(name, version, reason));
				outcomes.push(new PackageOutcome({ name, version, conclusion: "failed", reason }));
			}
		}
		if (entries.length < outcomes.length || Result.isFailure(order)) return { directory: files, outcomes };
		const { names, dependsOn, leftOut } = order.success;
		for (const { name, peer } of leftOut) yield* Effect.logInfo(formatPeerLeftOut(name, peer));
		const at = new Map(names.map((name, index) => [name, index] as const));
		const document = new PackagesDocument({
			$schema: PackagesIdentity.$id,
			commit: context.commit,
			packages: entries
				.map((entry) => new IndexedPackage({ ...entry, dependsOn: [...(dependsOn.get(entry.name) ?? [])] }))
				.sort((a, b) => (at.get(a.name) ?? 0) - (at.get(b.name) ?? 0)),
		});
		return { document, directory: files, outcomes };
	});
