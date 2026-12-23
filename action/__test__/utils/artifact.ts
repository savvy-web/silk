/**
 * A recording `Artifact` double for the suites that upload.
 *
 * Helper code only, not tests.
 */

import { readFileSync } from "node:fs";
import { Artifact, ArtifactError } from "@effected/github-actions";
import type { Layer } from "effect";
import { Effect } from "effect";

/** One upload as the kit was asked for it, with the bytes the file held at that moment. */
export interface UploadCall {
	readonly name: string;
	readonly files: ReadonlyArray<string>;
	readonly rootDirectory: string;
	readonly retentionDays: number | undefined;
	readonly bytes: Uint8Array;
}

/**
 * An `Artifact` whose `upload` records its call and answers id 41, 42, ... with a size that is not the document's, as
 * the kit's is the zip's. `failure` answers that error for the upload it names.
 */
export const recordingArtifact = (failure: (name: string) => ArtifactError | undefined = () => undefined) => {
	const uploads: Array<UploadCall> = [];
	const layer: Layer.Layer<Artifact> = Artifact.layerTest({
		upload: (name, files, rootDirectory, options) =>
			Effect.suspend(() => {
				uploads.push({
					name,
					files,
					rootDirectory,
					retentionDays: options?.retentionDays,
					bytes: new Uint8Array(readFileSync(files[0] ?? "")),
				});
				const error = failure(name);
				return error === undefined ? Effect.succeed({ id: 40 + uploads.length, size: 7 }) : Effect.fail(error);
			}),
	});
	return { uploads, layer };
};

/** A failed upload whose every free-text field holds a signed address and a response body. */
export const leakyUploadError = (secret: string): ArtifactError =>
	new ArtifactError({
		reason: "transferFailed",
		artifact: "changes-2",
		status: 403,
		detail: `PUT ${secret} answered <Error>${secret}</Error>`,
		stderr: secret,
		cause: new Error(secret),
	});
