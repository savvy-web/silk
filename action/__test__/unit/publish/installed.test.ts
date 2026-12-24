import { execFileSync } from "node:child_process";
import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, ActionOutputs, OidcTokenIssuer, ToolInstaller } from "@effected/github-actions";
import { NpmRegistry, PublishedVersion } from "@effected/npm";
import { Effect, FileSystem, Layer, Option, Redacted } from "effect";
import type { HttpClientRequest } from "effect/http";
import { HttpClient, HttpClientResponse } from "effect/http";
import { registryLayer } from "../../../src/layers/app.js";
import { runPublish } from "../../../src/steps/publish.js";
import { reporterRecordingLayer } from "../../utils/doubles.js";
import { stageManager } from "../../utils/package-manager.js";
import { integrityOf, line, release, tarball } from "../../utils/publishing.js";

describe("publishing with real processes", () => {
	it.live("unpacks the artifact with the kit and runs the installed npm, never the runner's", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-publish-live-" });
				const plan = release([{ name: "@okfit/cli" }]);
				const file = plan.publish.packages[0]?.targets[0]?.file ?? "";
				yield* fs.writeFileString(`${root}/${file}`, tarball("@okfit/cli", "1.0.0"));
				execFileSync("zip", ["-q", "artifact.zip", file], { cwd: root });
				const zip = yield* fs.readFile(`${root}/artifact.zip`);

				const note = (label: string) => `#!/bin/sh\nprintf '%s\\n' '${label}' "$@" >> '${root}/ran'\n`;
				const installed = yield* stageManager("npm", note("installed"));
				const runners = yield* stageManager("npm", note("runners"));

				const http = Layer.succeed(
					HttpClient.HttpClient,
					HttpClient.make((request, url) =>
						Effect.succeed(
							HttpClientResponse.fromWeb(
								request,
								url.host === "api.example.test"
									? new Response(null, { status: 302, headers: { location: "https://blob.example.test/a" } })
									: new Response(zip),
							),
						),
					),
				);
				const outcomes = yield* runPublish(plan.publish, {
					tempDirectory: root,
					environment: { PATH: `${runners.binDir}:/usr/bin:/bin` },
					os: "Linux",
					pathPrepends: [installed.binDir],
					token: Option.some(Redacted.make("t")),
					identityRegistries: new Map(),
				}).pipe(
					Effect.provide(
						Layer.mergeAll(
							ToolInstaller.layer,
							// Lists the version once an npm has run.
							NpmRegistry.layerTest({
								version: (name, version) =>
									Effect.map(Effect.orDie(fs.exists(`${root}/ran`)), (published) =>
										published
											? Option.some(
													PublishedVersion.make({
														name,
														version,
														integrity: integrityOf(tarball("@okfit/cli", "1.0.0")) as never,
													}),
												)
											: Option.none(),
									),
							}),
							reporterRecordingLayer([]),
							// Neither is used: npm's own registry is not listed.
							ActionOutputs.layerTest(),
							OidcTokenIssuer.layerTest(),
						).pipe(
							Layer.provideMerge(
								ActionEnvironment.layerTest({
									GITHUB_API_URL: "https://api.example.test",
									GITHUB_REPOSITORY: "okfit/okfit",
									RUNNER_TEMP: root,
								}),
							),
							Layer.provideMerge(http),
							Layer.provideMerge(NodeServices.layer),
						),
					),
					Effect.provide(NodeCrypto.layerDigest),
				);
				assert.deepStrictEqual(outcomes.map(line), ["@okfit/cli published"]);
				const ran = (yield* fs.readFileString(`${root}/ran`)).split("\n");
				assert.strictEqual(ran[0], "installed");
				assert.notInclude(ran, "runners");
				assert.strictEqual(ran[1], "publish");
				assert.isTrue(ran[2]?.endsWith(`/files/${file}`), ran[2]);
				const left = yield* fs.readDirectory(root);
				assert.deepStrictEqual(
					left.filter((name) => name.startsWith("silk-")),
					[],
					"the step left its directories behind",
				);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("the registry reads", () => {
	it.effect("asks no cache to answer for the registry", () =>
		Effect.gen(function* () {
			const sent: Array<HttpClientRequest.HttpClientRequest> = [];
			const client = HttpClient.make((request) =>
				Effect.sync(() => {
					sent.push(request);
					return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
				}),
			);
			yield* Effect.gen(function* () {
				const registry = yield* NpmRegistry;
				yield* registry.version("okfit", "1.0.0");
			}).pipe(Effect.provide(registryLayer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))));
			assert.strictEqual(sent[0]?.headers["cache-control"], "no-cache");
		}),
	);
});
