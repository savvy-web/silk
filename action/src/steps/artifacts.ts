/**
 * Step: make the plan's artifacts and upload them.
 *
 * @remarks
 * Each kind of source is made only when an artifact of it is declared. The changes are collected once for every
 * artifact of source `changes` (`artifacts/changes.ts`) and written as one file; the plan's one artifact of source
 * `packages` is packed (`artifacts/packages.ts`) into two, its files under its name and then their index under
 * `<name>-index`, and in a dry run into none. Every name has the run attempt after it (so that the upload of a re-run
 * is not refused for the first attempt's name). Everything is made under the runner's temp directory and removed.
 *
 * Everything is made before anything is uploaded, the changes first. **A package that was not packed is an answer, not
 * a failure of this step:** nothing at all is uploaded and the outcomes say why.
 *
 * Failure posture: fail-the-job, a dispatched plan's too. A bot writes a commit from the changes and publishes the
 * packed files, so a run without them did not finish. The error carries what had been uploaded and, once packed, the
 * outcomes, for the result.
 *
 * A failed upload is said with the kit's closed reason and the status alone: its `detail` and `cause` can
 * hold a signed address or what the service answered.
 *
 * The digest and the size answered are those of the document's bytes, not of the zip the kit uploads: the changes
 * document, or the index. The packed files are no one document, so their entry answers the index's digest, which
 * names the SHA-256 of each of them, and the bytes of the files together.
 *
 * @module steps/artifacts
 */

import { Hash } from "@effected/crypto";
import type { PackageManagerInstaller } from "@effected/github-actions";
import { ActionEnvironment, Artifact } from "@effected/github-actions";
import type { NpmRegistry } from "@effected/npm";
import type { ChangesDocument, PackageOutcome, PackagesSource, Plan } from "@savvy-web/sdk/plan";
import { CHANGES_FILE, PACKAGES_FILE, PackagesDocument } from "@savvy-web/sdk/plan";
import type { Path } from "effect";
import { Effect, FileSystem, Schema } from "effect";
import type { Digest } from "effect/crypto";
import type { ChildProcessSpawner } from "effect/process";
import type { ArtifactResult, ChangesOptions } from "../artifacts/changes.js";
import { ArtifactStepError, collectChanges, encodeChanges } from "../artifacts/changes.js";
import type { PackContext } from "../artifacts/packages.js";
import { packPackages } from "../artifacts/packages.js";
import {
	formatArtifactUploaded,
	formatDryRun,
	formatPackagesUploaded,
	formatPackingUnprepared,
	formatRunAttemptUnread,
	formatUploadFailed,
	formatWriteFailed,
} from "../format.js";

/** What the step runs against: the repository and, when the plan set anything up, what packing needs of it. */
export interface ArtifactsContext extends ChangesOptions {
	/** The changes, when an `update` collected them already. */
	readonly changes?: ChangesDocument;
	readonly setup?: Pick<PackContext, "host" | "runtimes">;
}

/** What the step did. */
export interface ArtifactsOutcome {
	readonly uploaded: ReadonlyArray<ArtifactResult>;
	/** One per package of a packages source; absent without one. */
	readonly packages?: ReadonlyArray<PackageOutcome>;
}

/** One upload, ready to be made. */
interface Upload {
	readonly name: string;
	readonly files: ReadonlyArray<string>;
	readonly directory: string;
	readonly retentionDays: number;
	readonly digest: string;
	readonly size: number;
	readonly log: string;
}

const unwritten = () => new ArtifactStepError({ reason: "write", message: formatWriteFailed() });

/** Writes `text` as `file` in a directory of its own, and answers both with the bytes' digest and size. */
const writeDocument = (tempDirectory: string, file: string, text: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const bytes = new TextEncoder().encode(text);
		const digest = yield* Hash.digest({ algorithm: "SHA-256", message: bytes, encoding: "hex" });
		const directory = yield* fs
			.makeTempDirectoryScoped({ directory: tempDirectory, prefix: "silk-artifacts-" })
			.pipe(Effect.mapError(unwritten));
		const path = `${directory}/${file}`;
		yield* fs.writeFile(path, bytes).pipe(Effect.mapError(unwritten));
		return { directory, files: [path], digest, size: bytes.length };
	});

/** Packs a packages source and answers its two uploads, none in a dry run or when a package was not packed. */
const packUploads = (
	source: PackagesSource,
	artifact: { readonly name: string; readonly retentionDays: number },
	runAttempt: number,
	context: ArtifactsContext,
) =>
	Effect.gen(function* () {
		if (context.setup === undefined) {
			return yield* new ArtifactStepError({ reason: "runner", message: formatPackingUnprepared() });
		}
		const packed = yield* packPackages(source, { ...context, ...context.setup });
		const { outcomes: packages } = packed;
		const none: ReadonlyArray<Upload> = [];
		if (packed.document === undefined) return { uploads: none, packages };
		if (source.dryRun === true) {
			yield* Effect.logInfo(formatDryRun(packages.length));
			return { uploads: none, packages };
		}
		const encoded = yield* Schema.encodeEffect(PackagesDocument)(packed.document).pipe(Effect.orDie);
		const index = yield* writeDocument(context.tempDirectory, PACKAGES_FILE, `${JSON.stringify(encoded)}\n`);
		const files = packed.document.packages.flatMap((each) => each.files);
		const size = files.reduce((total, file) => total + file.size, 0);
		const name = `${artifact.name}-${runAttempt}`;
		const indexName = `${artifact.name}-index-${runAttempt}`;
		const uploads: ReadonlyArray<Upload> = [
			{
				name,
				files: files.map((file) => `${packed.directory}/${file.file}`),
				directory: packed.directory,
				retentionDays: artifact.retentionDays,
				digest: index.digest,
				size,
				log: formatPackagesUploaded(name, files.length, size),
			},
			{
				...index,
				name: indexName,
				retentionDays: artifact.retentionDays,
				log: formatPackagesUploaded(indexName, 1, index.size),
			},
		];
		return { uploads, packages };
	});

/** Makes what each of the plan's artifacts is made of and uploads it. See the module doc. */
export const runArtifacts = (
	declared: NonNullable<Plan["artifacts"]>,
	context: ArtifactsContext,
): Effect.Effect<
	ArtifactsOutcome,
	ArtifactStepError,
	| ActionEnvironment
	| Artifact
	| ChildProcessSpawner.ChildProcessSpawner
	| Digest.Digest
	| FileSystem.FileSystem
	| NpmRegistry
	| PackageManagerInstaller
	| Path.Path
> =>
	Effect.scoped(
		Effect.gen(function* () {
			const environment = yield* ActionEnvironment;
			const artifacts = yield* Artifact;
			const { runAttempt } = yield* environment
				.pickGitHub("runAttempt")
				.pipe(Effect.mapError(() => new ArtifactStepError({ reason: "runner", message: formatRunAttemptUnread() })));

			// Once, and only when asked for: a tree the changes document refuses must not stop a run that only packs.
			const changes = declared.some((artifact) => artifact.source.kind === "changes")
				? yield* Effect.gen(function* () {
						const document = context.changes ?? (yield* collectChanges(context));
						const written = yield* writeDocument(context.tempDirectory, CHANGES_FILE, encodeChanges(document));
						return { ...written, paths: document.files.length };
					})
				: undefined;

			const uploads: Array<Upload> = [];
			let packages: ReadonlyArray<PackageOutcome> | undefined;
			for (const artifact of declared) {
				const { source } = artifact;
				if (source.kind === "packages") {
					const packed = yield* packUploads(source, artifact, runAttempt, context);
					packages = packed.packages;
					uploads.push(...packed.uploads);
				} else if (changes !== undefined) {
					const name = `${artifact.name}-${runAttempt}`;
					uploads.push({
						...changes,
						name,
						retentionDays: artifact.retentionDays,
						log: formatArtifactUploaded(name, changes.paths, changes.size),
					});
				}
			}
			const outcomes = packages === undefined ? {} : { packages };
			// A release is all of its packages: with one missing, nothing of the run is handed on.
			if (packages?.some((outcome) => outcome.conclusion === "failed") === true) {
				return { uploaded: [], ...outcomes };
			}

			const uploaded: Array<ArtifactResult> = [];
			for (const upload of uploads) {
				const { name, digest, size } = upload;
				const { id } = yield* artifacts
					.upload(name, upload.files, upload.directory, { retentionDays: upload.retentionDays })
					.pipe(
						Effect.mapError(
							(error) =>
								new ArtifactStepError({
									reason: "upload",
									message: formatUploadFailed(name, error.reason, error.status),
									uploaded,
									...outcomes,
								}),
						),
					);
				uploaded.push({ name, id, digest, size });
				yield* Effect.logInfo(upload.log);
			}
			return { uploaded, ...outcomes };
		}),
	);
