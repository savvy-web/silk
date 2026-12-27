/**
 * Packing and publishing against a real registry: verdaccio on this machine (`utils/registry.ts`), the npm beside the
 * node running the suite as the plan's pinned one, and the kit's own registry reads, download and unpacking.
 *
 * What is stood in for is GitHub (the artifact's download and the id-token service) and, in the last case, a registry
 * that takes a job's identity. Digests are compared with what the registry says and serves, never with what the step
 * reported.
 */

import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, ActionOutputs, OidcTokenIssuer, ToolInstaller } from "@effected/github-actions";
import { NpmRegistry } from "@effected/npm";
import { Effect, FileSystem, Layer, Option, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestConsole } from "effect/testing";
import { packPackages } from "../../src/artifacts/packages.js";
import { Reporter } from "../../src/bot/reporter.js";
import type { PlanEvent } from "../../src/contract/event.js";
import { ReleasePackage } from "../../src/contract/packages.js";
import { PackagesSource, PlanPublish } from "../../src/contract/plan.js";
import { registryLayer } from "../../src/layers/app.js";
import { runPublish } from "../../src/steps/publish.js";
import type { LogLine } from "../utils/doubles.js";
import { captureLogger } from "../utils/doubles.js";
import { recordingManagerInstaller, stageManager } from "../utils/package-manager.js";
import { HOST, NPM, RUNNER_OS, writeBuild } from "../utils/packing.js";
import { NPMJS, line } from "../utils/publishing.js";
import { IDENTITY_PATH, startGitHub, startIdentityProxy, startRegistry } from "../utils/registry.js";

const BIN = dirname(process.execPath);
const VERSION = execFileSync(`${BIN}/npm`, ["--version"], { encoding: "utf8" }).trim();
const IDENTITY_TOKEN = "header.identity-marker.signature";

/** Far above what a case takes on an idle machine, so that a loaded one fails nothing. */
const TIMEOUT = 240_000;

const CORE = "@okfit/core";
const CLI = "@okfit/cli";
const EXTRA = "okfit-extra";

/** The three packages of a release, `@okfit/cli` depending on `@okfit/core`, with `content` as every one's code. */
const packages = (registry: string, version = "1.0.0", content = "export {};\n") =>
	[
		{ path: "packages/core", name: CORE },
		{ path: "packages/cli", name: CLI, built: { dependencies: { [CORE]: version } } },
		{ path: "packages/extra", name: EXTRA },
	].map((each) => ({ ...each, version, targets: [{ id: "npm", registry }], files: { "index.js": content } }));

type Built = ReturnType<typeof packages>;

/** A packed release as the next run gets it: the plan's `publish` section and the artifact's zip. */
const pack = (built: Built) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-release-" }));
			const workspace = `${root}/workspace`;
			yield* fs.makeDirectory(`${root}/temp`);
			yield* writeBuild(workspace, built);
			const source = new PackagesSource({
				kind: "packages",
				npm: { ...NPM, version: VERSION },
				packages: built.map(({ name, version, path }) => ({ name, version, path })),
			});
			const packed = yield* packPackages(source, {
				workspace,
				commit: "0".repeat(40),
				tempDirectory: `${root}/temp`,
				environment: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
				os: RUNNER_OS,
				host: HOST,
				runtimes: [],
			}).pipe(
				Effect.provide(
					Layer.mergeAll(
						recordingManagerInstaller([], () => ({ directory: BIN, binDir: BIN })),
						NpmRegistry.layerTest(),
					),
				),
			);
			const document = packed.document;
			if (document === undefined) return yield* Effect.die(`not packed: ${JSON.stringify(packed.outcomes)}`);
			const files = document.packages.flatMap((each) => each.files.map((file) => file.file));
			execFileSync("zip", ["-q", `${root}/artifact.zip`, ...files], { cwd: packed.directory });
			const publish = new PlanPublish({
				artifactId: 77,
				maxBytes: 10_000_000,
				packages: document.packages.map(({ files: _, ...each }) => new ReleasePackage(each)),
			});
			return { publish, zip: yield* fs.readFile(`${root}/artifact.zip`) };
		}),
	);

type Release = Effect.Success<ReturnType<typeof pack>>;

/** The integrity the packed index states for `name`. */
const integrity = (release: Release, name: string): string =>
	release.publish.packages.find((each) => each.name === name)?.targets[0]?.integrity ?? "";

/**
 * The registry, GitHub, and an `npm` in front of the real one that notes every run, with the configuration it was
 * given: what a publish of these cases runs against.
 */
const arrange = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-publish-int-" });
	const registry = yield* startRegistry;
	const github = yield* startGitHub(IDENTITY_TOKEN);
	const record = `${root}/npm-runs`;
	const shim = yield* stageManager(
		"npm",
		`#!/bin/sh
{ printf 'ARGV %s\\n' "$*"; printf 'USERCONFIG %s\\n' "$npm_config_userconfig"; cat "$npm_config_userconfig"; printf '\\n'; } >> '${record}'
exec '${BIN}/npm' "$@"
`,
	);
	const runs = fs.readFileString(record).pipe(
		Effect.orElseSucceed(() => ""),
		Effect.map((text) =>
			text
				.split("ARGV ")
				.slice(1)
				.map((run) => {
					const [argv = "", path = "", ...userconfig] = run.split("\n");
					return { argv, path: path.slice("USERCONFIG ".length), userconfig: userconfig.join("\n") };
				}),
		),
	);
	/** The names of the tarballs npm was run to publish, in order. */
	const published = Effect.map(runs, (all) =>
		all.map(
			({ argv }) =>
				argv
					.split(" ")[1]
					?.split("/")
					.at(-1)
					?.replace(/\.npm\.tgz$/u, "") ?? argv,
		),
	);
	/** The user configuration of a job that holds the registry's token. */
	const credentials = `registry=${registry.url}/\n//${new URL(registry.url).host}/:_authToken=${registry.token}\n`;

	const publish = (
		release: Release,
		options: {
			readonly npmrc?: string;
			readonly identities?: ReadonlyMap<string, string>;
			/** Runs with each event, before the step goes on. */
			readonly emit?: (event: PlanEvent) => Effect.Effect<void>;
		} = {},
	) =>
		Effect.gen(function* () {
			github.artifact(release.zip);
			const lines: Array<LogLine> = [];
			const masked: Array<string> = [];
			const { outcomes, printed } = yield* runPublish(release.publish, {
				tempDirectory: root,
				environment: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
				os: RUNNER_OS,
				pathPrepends: [shim.binDir, BIN],
				token: Option.some(Redacted.make("job-token")),
				identityRegistries: options.identities ?? new Map(),
				npmrc: options.npmrc ?? credentials,
			}).pipe(
				// What npm said is written to the console, past the logger.
				Effect.flatMap((outcomes) =>
					Effect.map(TestConsole.logLines, (written) => ({ outcomes, printed: written.map(String) })),
				),
				Effect.provide(
					Layer.mergeAll(
						ToolInstaller.layer,
						registryLayer,
						OidcTokenIssuer.layerUnmasked,
						Layer.succeed(Reporter, { emit: options.emit ?? (() => Effect.void) }),
						captureLogger(lines),
						TestConsole.layer,
					).pipe(
						Layer.provideMerge(
							ActionOutputs.layerTest({
								setSecret: (value) =>
									Effect.sync(() => {
										masked.push(value);
									}),
							}),
						),
						Layer.provideMerge(
							ActionEnvironment.layerTest({
								GITHUB_API_URL: github.url,
								GITHUB_REPOSITORY: "okfit/okfit",
								RUNNER_TEMP: root,
								ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url}/id-token?api-version=2.0`,
								ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
							}),
						),
						Layer.provideMerge(FetchHttpClient.layer),
					),
				),
			);
			return {
				outcomes: outcomes.map((outcome) => line({ ...outcome, registry: NPMJS })),
				lines,
				printed,
				masked,
			};
		});

	return { registry, github, runs, published, publish };
});

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);

/** That the registry states and serves, for each package, the bytes the release's index names. */
const assertHeld = (
	registry: Effect.Success<typeof arrange>["registry"],
	release: Release,
	names: ReadonlyArray<string> = [CORE, CLI, EXTRA],
) =>
	Effect.forEach(names, (name) =>
		Effect.gen(function* () {
			const expected = integrity(release, name);
			assert.match(expected, /^sha512-/u);
			assert.deepStrictEqual(yield* registry.held(name, "1.0.0"), { stated: expected, served: expected }, name);
		}),
	);

describe("publishing to a real registry", () => {
	it.live(
		"publishes a release, and run again finds all of it there and starts no npm",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const world = yield* arrange;
					const release = yield* pack(packages(world.registry.url));
					const first = yield* world.publish(release);
					assert.sameMembers(first.outcomes, [`${CORE} published`, `${CLI} published`, `${EXTRA} published`]);
					yield* assertHeld(world.registry, release);
					const runs = (yield* world.runs).length;
					assert.strictEqual(runs, 3);

					const second = yield* world.publish(release);
					assert.sameMembers(second.outcomes, [`${CORE} present`, `${CLI} present`, `${EXTRA} present`]);
					assert.strictEqual((yield* world.runs).length, runs, "npm was started again");
				}),
			).pipe(Effect.provide(platform)),
		TIMEOUT,
	);

	it.live(
		"goes on after a run broken off after the first package, and publishes no version twice",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const world = yield* arrange;
					const release = yield* pack(packages(world.registry.url));
					const [first = "", ...rest] = release.publish.packages.map((each) => each.name);
					const broken = yield* Effect.exit(world.publish(release, { emit: () => Effect.die("the run stopped") }));
					assert.strictEqual(broken._tag, "Failure");
					assert.deepStrictEqual((yield* world.registry.listed(first)).versions, ["1.0.0"]);
					for (const name of rest) assert.deepStrictEqual((yield* world.registry.listed(name)).versions, [], name);

					const again = yield* world.publish(release);
					assert.deepStrictEqual(again.outcomes, [`${first} present`, ...rest.map((name) => `${name} published`)]);
					yield* assertHeld(world.registry, release);
					const published = yield* world.published;
					assert.strictEqual(published.length, 3);
					assert.strictEqual(new Set(published).size, 3, published.join());
				}),
			).pipe(Effect.provide(platform)),
		TIMEOUT,
	);

	it.live(
		"refuses a version that is there with other content, holds back what needs it and publishes the rest",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const world = yield* arrange;
					const other = yield* pack(
						packages(world.registry.url, "1.0.0", "export const other = 1;\n").filter((each) => each.name === CORE),
					);
					assert.deepStrictEqual((yield* world.publish(other)).outcomes, [`${CORE} published`]);
					const release = yield* pack(packages(world.registry.url));
					assert.notStrictEqual(integrity(release, CORE), integrity(other, CORE));

					const ran = yield* world.publish(release);
					assert.sameMembers(ran.outcomes, [
						`${CORE} failed digest-differs`,
						`${CLI} held-back dependency-failed`,
						`${EXTRA} published`,
					]);
					yield* assertHeld(world.registry, other, [CORE]);
					yield* assertHeld(world.registry, release, [EXTRA]);
					assert.deepStrictEqual((yield* world.registry.listed(CLI)).versions, []);
				}),
			).pipe(Effect.provide(platform)),
		TIMEOUT,
	);

	it.live(
		"leaves latest where it is when asked for a lower version, which npm refuses",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const world = yield* arrange;
					const only = (version: string) =>
						pack(packages(world.registry.url, version).filter((each) => each.name === EXTRA));
					yield* world.publish(yield* only("1.1.0"));

					const lower = yield* world.publish(yield* only("1.0.0"));
					assert.deepStrictEqual(lower.outcomes, [`${EXTRA} failed refused`]);
					assert.include(lower.printed.join("\n"), 'Cannot implicitly apply the "latest"');
					assert.deepStrictEqual(yield* world.registry.listed(EXTRA), { versions: ["1.1.0"], latest: "1.1.0" });
				}),
			).pipe(Effect.provide(platform)),
		TIMEOUT,
	);

	// npm looks a credential up under the registry's directory, so a path written without its slash would find none.
	for (const ending of ["", "/"]) {
		it.live(
			`writes to a listed registry with a path ${ending === "" ? "without" : "with"} a trailing slash, with the job's identity, and takes it out of npm's configuration`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const world = yield* arrange;
						const bearer = `pnpr_workload_${IDENTITY_TOKEN}`;
						const proxy = yield* startIdentityProxy(world.registry.url, world.registry.token, bearer);
						const registry = `${proxy.url}${IDENTITY_PATH}${ending}`;
						const release = yield* pack(packages(registry).filter((each) => each.name === EXTRA));
						// No credential of its own: only the minted one can authorize the write.
						const npmrc = `registry=${proxy.url}/\n`;
						let after: string | undefined;
						const ran = yield* world.publish(release, {
							npmrc,
							identities: new Map([[`${proxy.url}${IDENTITY_PATH}`, "registry.example.test"]]),
							// npm has ended and its directory is still there when the outcome is sent.
							emit: () =>
								Effect.gen(function* () {
									const run = (yield* world.runs).at(-1);
									after = yield* fs.readFileString(run?.path ?? "").pipe(Effect.orDie);
								}),
						});
						assert.deepStrictEqual(ran.outcomes, [`${EXTRA} published`]);
						yield* assertHeld(world.registry, release, [EXTRA]);

						const asked = world.github.requests.filter((request) => request.path.startsWith("/id-token"));
						assert.deepStrictEqual(asked, [
							{
								method: "GET",
								path: "/id-token?api-version=2.0&audience=registry.example.test",
								authorization: "Bearer request-token",
							},
						]);
						const writes = proxy.requests.filter((request) => request.method === "PUT");
						assert.deepStrictEqual(
							writes.map((request) => request.authorization),
							[`Bearer ${bearer}`],
						);
						assert.include((yield* world.runs).at(-1)?.userconfig ?? "", `:_authToken=${bearer}`);
						assert.strictEqual(after, npmrc);
						assert.include(ran.masked, IDENTITY_TOKEN);
					}),
				).pipe(Effect.provide(platform)),
			TIMEOUT,
		);
	}

	it.live(
		"leaves latest where it is on a listed registry too, where npm's own check is off",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const world = yield* arrange;
					const bearer = `pnpr_workload_${IDENTITY_TOKEN}`;
					const proxy = yield* startIdentityProxy(world.registry.url, world.registry.token, bearer);
					const only = (version: string) => pack(packages(proxy.url, version).filter((each) => each.name === EXTRA));
					const options = {
						npmrc: `registry=${proxy.url}/\n`,
						identities: new Map([[proxy.url, "registry.example.test"]]),
					};
					assert.deepStrictEqual((yield* world.publish(yield* only("1.1.0"), options)).outcomes, [
						`${EXTRA} published`,
					]);

					const lower = yield* world.publish(yield* only("1.0.0"), options);
					assert.deepStrictEqual(lower.outcomes, [`${EXTRA} failed refused`]);
					assert.strictEqual((yield* world.runs).length, 1, "npm was run for the lower version");
					assert.deepStrictEqual(yield* world.registry.listed(EXTRA), { versions: ["1.1.0"], latest: "1.1.0" });
				}),
			).pipe(Effect.provide(platform)),
		TIMEOUT,
	);
});
