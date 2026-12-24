import { createHash } from "node:crypto";
import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, PackageManagerInstaller, PackageManagerInstallerError } from "@effected/github-actions";
import { NpmRegistry } from "@effected/npm";
import { Effect, FileSystem, Layer, Option, PlatformError, Result } from "effect";
import { PackagesIdentity } from "../../../src/contract/identity.js";
import { ChangesSource, PackagesSource, PlanArtifact } from "../../../src/contract/plan.js";
import { runArtifacts } from "../../../src/steps/artifacts.js";
import { leakyUploadError, recordingArtifact } from "../../utils/artifact.js";
import { recordingManagerInstaller } from "../../utils/package-manager.js";
import type { BuiltPackage } from "../../utils/packing.js";
import { NPM, RUNTIMES, stageNpm, writeBuild } from "../../utils/packing.js";
import { makeRepository, repositoryEnvironment, shell } from "../../utils/repository.js";

/** The failures of `runArtifacts` that are the runner's own; what it uploads is pinned through `program.test.ts`. */

const DECLARED = [
	new PlanArtifact({ name: "changes", retentionDays: 1, source: new ChangesSource({ kind: "changes" }) }),
];

const packedSource = (dryRun?: true) =>
	new PlanArtifact({
		name: "release",
		retentionDays: 5,
		source: new PackagesSource({
			kind: "packages",
			npm: NPM,
			packages: [{ name: "okfit", version: "1.0.0", path: "packages/okfit" }],
			...(dryRun === undefined ? {} : { dryRun }),
		}),
	});

/** Runs the step over a repository holding one built package and an entry the changes document refuses. */
const packing = (arrangement: {
	readonly declared: ReadonlyArray<PlanArtifact>;
	readonly built?: Partial<BuiltPackage>;
	/** Whether the tree holds only what the changes document accepts. */
	readonly collectable?: boolean;
	readonly upload?: ReturnType<typeof recordingArtifact>;
	readonly unprepared?: boolean;
	readonly installer?: Layer.Layer<PackageManagerInstaller>;
	readonly registry?: Layer.Layer<NpmRegistry>;
}) =>
	Effect.scoped(
		Effect.gen(function* () {
			const repository = yield* makeRepository("printf one > kept");
			yield* writeBuild(repository.workspace, [
				{ path: "packages/okfit", name: "okfit", version: "1.0.0", ...arrangement.built },
			]);
			shell(repository.workspace, arrangement.collectable === true ? "printf x > added" : "ln -s kept link");
			const upload = arrangement.upload ?? recordingArtifact();
			const npm = yield* stageNpm;
			const outcome = yield* Effect.result(
				runArtifacts(arrangement.declared, {
					workspace: repository.workspace,
					commit: repository.commit,
					tempDirectory: repository.temp,
					environment: repositoryEnvironment,
					os: "Linux",
					...(arrangement.unprepared === true
						? {}
						: { setup: { host: { platform: "linux", arch: "x64" }, runtimes: RUNTIMES } }),
				}).pipe(
					Effect.provide(
						Layer.mergeAll(
							upload.layer,
							ActionEnvironment.layerTest({ GITHUB_RUN_ATTEMPT: "3" }),
							NodeCrypto.layerDigest,
							arrangement.registry ?? NpmRegistry.layerTest(),
							arrangement.installer ?? npm.layer,
						),
					),
				),
			);
			return { outcome, uploads: upload.uploads };
		}),
	).pipe(Effect.provide(NodeServices.layer));

const succeeded = (run: Effect.Success<ReturnType<typeof packing>>) => {
	assert.isTrue(Result.isSuccess(run.outcome), Result.isFailure(run.outcome) ? run.outcome.failure.message : "");
	return Result.getOrThrow(run.outcome);
};

const failed = (run: Effect.Success<ReturnType<typeof packing>>) => {
	assert.isTrue(Result.isFailure(run.outcome), "expected the step to fail");
	if (!Result.isFailure(run.outcome)) throw new Error("unreachable");
	return run.outcome.failure;
};

const failureOf = (arrangement: {
	readonly declared?: ReadonlyArray<PlanArtifact>;
	readonly attempt?: string;
	readonly temp?: (temp: string) => string;
	readonly faults?: (fs: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>;
}) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const repository = yield* makeRepository("true");
			shell(repository.workspace, "printf x > added");
			const upload = recordingArtifact();
			const error = yield* runArtifacts(arrangement.declared ?? DECLARED, {
				workspace: repository.workspace,
				commit: repository.commit,
				tempDirectory: arrangement.temp?.(repository.temp) ?? repository.temp,
				environment: repositoryEnvironment,
				os: "Linux",
			}).pipe(
				Effect.provideService(FileSystem.FileSystem, { ...fs, ...arrangement.faults?.(fs) }),
				Effect.provide(
					Layer.mergeAll(
						upload.layer,
						// An empty variable reads as missing; the double would otherwise answer a default attempt.
						ActionEnvironment.layerTest({ GITHUB_RUN_ATTEMPT: arrangement.attempt ?? "" }),
						NodeCrypto.layerDigest,
						NpmRegistry.layerTest(),
						PackageManagerInstaller.layerTest(),
					),
				),
				Effect.flip,
			);
			assert.deepStrictEqual(upload.uploads, []);
			return error;
		}),
	).pipe(Effect.provide(NodeServices.layer));

const denied = () =>
	Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "test" }));

describe("runArtifacts", () => {
	// The tree holds a symbolic link, which a changes document refuses: nobody asked for one.
	it.live("uploads a release's files and then their index, without collecting changes nobody asked for", () =>
		Effect.gen(function* () {
			const run = yield* packing({ declared: [packedSource()] });
			const done = succeeded(run);
			assert.deepStrictEqual(
				run.uploads.map((call) => [call.name, call.retentionDays]),
				[
					["release-3", 5],
					["release-index-3", 5],
				],
			);
			const [files, index] = run.uploads;
			if (files === undefined || index === undefined) return;
			assert.deepStrictEqual(files.files.map((file) => file.slice(files.rootDirectory.length + 1)).sort(), [
				"okfit-1.0.0.npm.api.json",
				"okfit-1.0.0.npm.meta.tgz",
				"okfit-1.0.0.npm.sbom.json",
				"okfit-1.0.0.npm.tgz",
			]);
			assert.deepStrictEqual(index.files, [`${index.rootDirectory}/packages.json`]);
			assert.notStrictEqual(index.rootDirectory, files.rootDirectory);
			const document = JSON.parse(new TextDecoder().decode(index.bytes)) as {
				readonly $schema: string;
				readonly packages: ReadonlyArray<{ readonly files: ReadonlyArray<{ readonly size: number }> }>;
			};
			assert.strictEqual(document.$schema, PackagesIdentity.$id);
			const digest = createHash("sha256").update(index.bytes).digest("hex");
			const size = document.packages[0]?.files.reduce((total, file) => total + file.size, 0);
			assert.deepStrictEqual(done.uploaded, [
				{ name: "release-3", id: 41, digest, size: size ?? 0 },
				{ name: "release-index-3", id: 42, digest, size: index.bytes.length },
			]);
			assert.deepStrictEqual(
				done.packages?.map((outcome) => outcome.conclusion),
				["packed"],
			);
		}),
	);

	it.live("uploads nothing when a package is not packed, not even the changes, and answers why", () =>
		Effect.gen(function* () {
			const run = yield* packing({
				declared: [...DECLARED, packedSource()],
				built: { targets: null },
				collectable: true,
			});
			const done = succeeded(run);
			assert.deepStrictEqual(run.uploads, []);
			assert.deepStrictEqual(done.uploaded, []);
			assert.deepStrictEqual(
				done.packages?.map((outcome) => [outcome.name, outcome.conclusion, outcome.reason]),
				[["okfit", "failed", "not-built"]],
			);
		}),
	);

	it.live("still collects changes when the plan declares them, before it packs", () =>
		Effect.gen(function* () {
			const error = failed(yield* packing({ declared: [packedSource(), ...DECLARED] }));
			assert.strictEqual(error.reason, "symlink", error.message);
		}),
	);

	it.live("uploads the changes and no package in a dry run", () =>
		Effect.gen(function* () {
			const run = yield* packing({
				declared: [packedSource(true), ...DECLARED],
				collectable: true,
				registry: NpmRegistry.layerTest({ versions: () => Effect.succeed(Option.some(["0.9.0"])) }),
			});
			assert.deepStrictEqual(
				succeeded(run).packages?.map((outcome) => outcome.conclusion),
				["packed"],
			);
			assert.deepStrictEqual(
				run.uploads.map((call) => call.name),
				["changes-3"],
			);
		}),
	);

	it.live("keeps the outcomes and what was uploaded when the index cannot be uploaded", () =>
		Effect.gen(function* () {
			const upload = recordingArtifact((name) =>
				name === "release-index-3" ? leakyUploadError("distinctive") : undefined,
			);
			const error = failed(yield* packing({ declared: [packedSource()], upload }));
			assert.strictEqual(error.reason, "upload", error.message);
			assert.include(error.message, "release-index-3");
			assert.deepStrictEqual(
				error.uploaded?.map((entry) => entry.name),
				["release-3"],
			);
			assert.deepStrictEqual(
				error.packages?.map((outcome) => outcome.conclusion),
				["packed"],
			);
		}),
	);

	it.live("fails when the pinned npm cannot be installed", () =>
		Effect.gen(function* () {
			const installer = recordingManagerInstaller(
				[],
				() =>
					new PackageManagerInstallerError({
						reason: "integrityMismatch",
						artifact: "package",
						name: "npm",
						version: NPM.version,
					}),
			);
			const run = yield* packing({ declared: [packedSource()], installer });
			assert.strictEqual(failed(run).reason, "npm");
			assert.deepStrictEqual(run.uploads, []);
		}),
	);

	it.live("fails when setup installed nothing to pack with", () =>
		Effect.gen(function* () {
			const error = failed(yield* packing({ declared: [packedSource()], unprepared: true }));
			assert.strictEqual(error.reason, "runner", error.message);
		}),
	);

	it.live("fails without a run attempt", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({});
			assert.strictEqual(error.reason, "runner", error.message);
		}),
	);

	it.live("fails when the temp directory cannot hold the index", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ attempt: "1", temp: (temp) => `${temp}/absent` });
			assert.strictEqual(error.reason, "write", error.message);
		}),
	);

	it.live("fails when the document cannot be written", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ attempt: "1", faults: () => ({ writeFile: denied }) });
			assert.strictEqual(error.reason, "write", error.message);
		}),
	);

	it.live("fails when a changed file cannot be read, and names it", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ attempt: "1", faults: () => ({ readFile: denied }) });
			assert.strictEqual(error.reason, "read", error.message);
			assert.include(error.message, '"added"');
		}),
	);
});
