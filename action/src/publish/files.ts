/**
 * The packed files of an earlier run: downloaded, unpacked and checked against the plan's digests.
 *
 * @remarks
 * The artifact is another run's, which the kit's `Artifact` (`@effected/github-actions`) cannot read. The kit's
 * `WorkflowArtifact` can, but it is in `@effected/github`, which `src/` may not import (engine confinement), so the
 * public REST route is called here with the runtime's `HttpClient`: GitHub answers a redirect to a signed address,
 * which is followed by hand so that it never gets the token. The bytes are read under the plan's `maxBytes`.
 *
 * Failure posture: fail-the-job. Nothing has been published when this fails, so the run may be made again. No message
 * holds an address, a header or anything a server said.
 *
 * @module publish/files
 */

import { Hash } from "@effected/crypto";
import { ActionEnvironment, ToolInstaller } from "@effected/github-actions";
import { HttpTracing, ResponseBody } from "@effected/http";
import type { Redacted } from "effect";
import { Data, Effect, FileSystem, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { ReleasePackage } from "../contract/packages.js";
import type { PlanPublish } from "../contract/plan.js";
import { formatDownloadFailed, formatFileDiffers } from "../format.js";

/** Raised when the step could not start publishing: nothing has been published. */
export class PublishStepError extends Data.TaggedError("PublishStepError")<{
	readonly message: string;
}> {}

/** The longest the whole download may take. */
const DOWNLOAD_TIMEOUT = "10 minutes";

const failed = (why: string) => new PublishStepError({ message: formatDownloadFailed(why) });

/** The artifact's zip, whole. */
const zipOf = (spec: PlanPublish, token: Redacted.Redacted<string>) =>
	Effect.gen(function* () {
		const environment = yield* ActionEnvironment;
		const { apiUrl, repository } = yield* environment
			.pickGitHub("apiUrl", "repository")
			.pipe(Effect.mapError(() => failed("the repository could not be read from the runner's environment")));
		const client = HttpTracing.withoutPropagation(yield* HttpClient.HttpClient);
		const unreached = Effect.mapError(() => failed("GitHub could not be reached"));
		const redirect = yield* client
			.execute(
				HttpClientRequest.get(`${apiUrl}/repos/${repository}/actions/artifacts/${spec.artifactId}/zip`).pipe(
					HttpClientRequest.setHeaders({ accept: "application/vnd.github+json", "user-agent": "silk-action" }),
					HttpClientRequest.bearerToken(token),
				),
			)
			.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }), unreached);
		const location = redirect.headers.location;
		if (redirect.status < 300 || redirect.status >= 400 || location === undefined) {
			return yield* failed(`GitHub answered ${redirect.status}`);
		}
		const response = yield* client.execute(HttpClientRequest.get(location)).pipe(unreached);
		if (response.status !== 200) return yield* failed(`its storage answered ${response.status}`);
		return yield* ResponseBody.readLimited(response, { maxBytes: spec.maxBytes }).pipe(
			Effect.mapError((error) =>
				failed(
					error._tag === "HttpBodyTooLargeError" ? `it is more than ${spec.maxBytes} bytes` : "the transfer broke off",
				),
			),
		);
	}).pipe(
		Effect.timeoutOrElse({
			duration: DOWNLOAD_TIMEOUT,
			orElse: () => Effect.fail(failed("it took too long")),
		}),
	);

/**
 * Downloads the plan's artifact with the job's token and unpacks it under `tempDirectory`; answers the directory, which
 * is removed with the enclosing scope.
 */
export const downloadFiles = (
	spec: PlanPublish,
	token: Option.Option<Redacted.Redacted<string>>,
	tempDirectory: string,
) =>
	Effect.gen(function* () {
		if (Option.isNone(token)) return yield* failed("the token input is empty");
		const bytes = yield* zipOf(spec, token.value);
		const fs = yield* FileSystem.FileSystem;
		const installer = yield* ToolInstaller;
		const unwritten = Effect.mapError(() => failed("it could not be written under the runner's temp directory"));
		const root = yield* fs
			.makeTempDirectoryScoped({ directory: tempDirectory, prefix: "silk-publish-" })
			.pipe(unwritten);
		yield* fs.writeFile(`${root}/artifact.zip`, bytes).pipe(unwritten);
		return yield* installer
			.extractZip(`${root}/artifact.zip`, { destination: `${root}/files` })
			.pipe(Effect.mapError(() => failed("it could not be unpacked")));
	});

/** The names of the packages with a tarball that is missing from `directory` or is not the one the plan names. */
export const differingPackages = (directory: string, packages: ReadonlyArray<ReleasePackage>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const differing = new Set<string>();
		for (const { name, targets } of packages) {
			for (const { file, sha256 } of targets) {
				const digest = yield* fs.readFile(`${directory}/${file}`).pipe(
					Effect.flatMap((message) => Hash.digest({ algorithm: "SHA-256", message, encoding: "hex" })),
					Effect.option,
				);
				if (Option.getOrUndefined(digest) === sha256) continue;
				yield* Effect.logWarning(formatFileDiffers(name, file));
				differing.add(name);
			}
		}
		return differing;
	});
