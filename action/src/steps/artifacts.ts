/**
 * Step: make the plan's artifacts and upload them.
 *
 * @remarks
 * The changes are collected once for every artifact of source `changes`
 * (`artifacts/changes.ts`), written as one file under the runner's temp directory, uploaded under each
 * artifact's name with the run attempt after it (so that the upload of a re-run is not refused for the first
 * attempt's name) and removed.
 *
 * Failure posture: fail-the-job, a dispatched plan's too. A bot writes a commit from the document, so a run
 * without it did not finish. The error carries what had been uploaded, for the result.
 *
 * A failed upload is said with the kit's closed reason and the status alone: its `detail` and `cause` can
 * hold a signed address or what the service answered.
 *
 * The digest and the size answered are those of the document's bytes, not of the zip the kit uploads.
 *
 * Source `packages` is not built yet: an artifact of it fails the step with `unsupported`.
 *
 * @module steps/artifacts
 */

import { Hash } from "@effected/crypto";
import { ActionEnvironment, Artifact } from "@effected/github-actions";
import type { Path } from "effect";
import { Effect, FileSystem } from "effect";
import type { Digest } from "effect/crypto";
import type { ChildProcessSpawner } from "effect/process";
import type { ArtifactResult, ChangesOptions } from "../artifacts/changes.js";
import { ArtifactStepError, collectChanges, encodeChanges } from "../artifacts/changes.js";
import { CHANGES_FILE } from "../contract/changes.js";
import type { Plan } from "../contract/plan.js";
import {
	formatArtifactUploaded,
	formatRunAttemptUnread,
	formatSourceUnsupported,
	formatUploadFailed,
	formatWriteFailed,
} from "../format.js";

/** Makes the changes document and uploads it as each of the plan's artifacts. */
export const runArtifacts = (
	declared: NonNullable<Plan["artifacts"]>,
	context: ChangesOptions,
): Effect.Effect<
	ReadonlyArray<ArtifactResult>,
	ArtifactStepError,
	| ActionEnvironment
	| Artifact
	| ChildProcessSpawner.ChildProcessSpawner
	| Digest.Digest
	| FileSystem.FileSystem
	| Path.Path
> =>
	Effect.scoped(
		Effect.gen(function* () {
			const environment = yield* ActionEnvironment;
			const artifacts = yield* Artifact;
			const fs = yield* FileSystem.FileSystem;
			const { runAttempt } = yield* environment
				.pickGitHub("runAttempt")
				.pipe(Effect.mapError(() => new ArtifactStepError({ reason: "runner", message: formatRunAttemptUnread() })));

			const document = yield* collectChanges(context);
			const bytes = new TextEncoder().encode(encodeChanges(document));
			const digest = yield* Hash.digest({ algorithm: "SHA-256", message: bytes, encoding: "hex" });

			const unwritten = () => new ArtifactStepError({ reason: "write", message: formatWriteFailed() });
			const directory = yield* fs
				.makeTempDirectoryScoped({ directory: context.tempDirectory, prefix: "silk-artifacts-" })
				.pipe(Effect.mapError(unwritten));
			const file = `${directory}/${CHANGES_FILE}`;
			yield* fs.writeFile(file, bytes).pipe(Effect.mapError(unwritten));

			// What each source kind uploads, `undefined` for one this build cannot make. A kind added to the plan and not
			// here does not compile.
			const made: Record<
				NonNullable<Plan["artifacts"]>[number]["source"]["kind"],
				{ readonly file: string; readonly paths: number; readonly size: number; readonly digest: string } | undefined
			> = { changes: { file, paths: document.files.length, size: bytes.length, digest }, packages: undefined };

			const uploaded: Array<ArtifactResult> = [];
			for (const artifact of declared) {
				const name = `${artifact.name}-${runAttempt}`;
				const source = made[artifact.source.kind];
				if (source === undefined) {
					return yield* new ArtifactStepError({
						reason: "unsupported",
						message: formatSourceUnsupported(name, artifact.source.kind),
						uploaded,
					});
				}
				const { id } = yield* artifacts
					.upload(name, [source.file], directory, { retentionDays: artifact.retentionDays })
					.pipe(
						Effect.mapError(
							(error) =>
								new ArtifactStepError({
									reason: "upload",
									message: formatUploadFailed(name, error.reason, error.status),
									uploaded,
								}),
						),
					);
				uploaded.push({ name, id, digest: source.digest, size: source.size });
				yield* Effect.logInfo(formatArtifactUploaded(name, source.paths, source.size));
			}
			return uploaded;
		}),
	);
