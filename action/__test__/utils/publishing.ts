/**
 * What the publish suites share: a registry, an npm and an artifact service that live in memory, and a clock the test
 * turns.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * Nothing here touches the disk, the network or a process, so `TestClock` alone decides how long anything takes: the
 * filesystem is `@effected/memfs`, the spawner answers for `npm`, the HTTP client answers GitHub's two routes and the
 * tool installer's `extractZip` writes the artifact's files. A tarball's bytes are the JSON of its name and version,
 * which is how the fake npm knows what it was handed.
 */

import { createHash } from "node:crypto";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
	ActionEnvironment,
	ActionOutputs,
	OidcTokenError,
	OidcTokenIssuer,
	ToolInstaller,
	ToolInstallerError,
} from "@effected/github-actions";
import { MemoryFileSystem } from "@effected/memfs";
import { NpmRegistry, PublishedVersion, RegistryReadError } from "@effected/npm";
import type { Duration } from "effect";
import { Clock, Effect, Fiber, FileSystem, Layer, Option, Path, Redacted, Sink, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import type { PlanEvent } from "../../src/contract/event.js";
import { PackageTarget, ReleasePackage } from "../../src/contract/packages.js";
import { PlanPublish } from "../../src/contract/plan.js";
import { runPublish } from "../../src/steps/publish.js";
import type { LogLine } from "./doubles.js";
import { captureLogger, reporterRecordingLayer } from "./doubles.js";

export const NPMJS = "https://registry.npmjs.org";
export const OTHER = "https://other.example.test";
export const JOB_TOKEN = "ghs_job_token_marker";
export const SIGNED = "https://blob.example.test/artifact.zip?sig=signed-marker";
export const PNPR = "https://pnpr.example.test";
export const AUDIENCE = "pnpr.example.test";
export const IDENTITY_TOKEN = "header.identity-marker.signature";

/** The bytes of a tarball: who it is, and which build of it, so that two registries can get two digests. */
export const tarball = (name: string, version: string, build = "a"): string => JSON.stringify({ name, version, build });

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const integrityOf = (text: string | Uint8Array): string =>
	`sha512-${createHash("sha512").update(text).digest("base64")}`;

export interface TargetSpec {
	readonly registry?: string;
	readonly name?: string;
	readonly build?: string;
	readonly provenance?: boolean;
	readonly access?: "public" | "restricted";
}

export interface PackageSpec {
	readonly name: string;
	readonly version?: string;
	readonly dependsOn?: ReadonlyArray<string>;
	readonly requires?: ReadonlyArray<{ readonly name: string; readonly version: string }>;
	readonly targets?: ReadonlyArray<TargetSpec>;
}

const fileName = (name: string, version: string, build: string): string =>
	`${name.replace("@", "").replace("/", "-")}-${version}.${build}.tgz`;

/** The plan's `publish` section for these packages, and the files the artifact holds. */
export const release = (specs: ReadonlyArray<PackageSpec>) => {
	const files: Record<string, string> = {};
	const packages = specs.map((spec) => {
		const version = spec.version ?? "1.0.0";
		const targets = (spec.targets ?? [{}]).map((target) => {
			const build = target.build ?? "a";
			const name = target.name ?? spec.name;
			const file = fileName(spec.name, version, build);
			const bytes = tarball(name, version, build);
			files[file] = bytes;
			return new PackageTarget({
				name,
				registry: target.registry ?? NPMJS,
				access: target.access ?? "public",
				provenance: target.provenance ?? true,
				file,
				sha256: sha256(bytes),
				integrity: integrityOf(bytes),
			});
		});
		return new ReleasePackage({
			name: spec.name,
			version,
			dependsOn: spec.dependsOn ?? [],
			requires: spec.requires ?? [],
			targets,
		});
	});
	return { publish: new PlanPublish({ artifactId: 77, maxBytes: 1000, packages }), files };
};

/** What one `npm publish` does; the default takes the tarball and lists it at once. */
export interface NpmAnswer {
	/** npm's error text; absent means it succeeds. */
	readonly stderr?: string;
	/** What the registry holds afterwards: the tarball's digest, another, or nothing. Default: `same` on success. */
	readonly lands?: "same" | "other" | "nothing";
	/** How long after the run the registry lists it. */
	readonly after?: number;
	/** It never ends. */
	readonly hangs?: boolean;
}

export interface NpmRun {
	readonly command: string;
	readonly argv: ReadonlyArray<string>;
	readonly cwd: string | undefined;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly userconfig: string;
}

export interface World {
	/** `<registry> <name>@<version>` to what the registry holds. */
	readonly registry?: Readonly<Record<string, { readonly integrity?: string }>>;
	/** Keys whose reads fail. */
	readonly unreadable?: ReadonlyArray<string>;
	/** By tarball file name, or `<file> <registry>`. */
	readonly npm?: Readonly<Record<string, NpmAnswer>>;
	/** The artifact's files, when they differ from what the plan says. */
	readonly files?: Readonly<Record<string, string>>;
	readonly environment?: Readonly<Record<string, string>>;
	/** Answers the download instead of the artifact. */
	readonly http?: (url: string) => Response | undefined;
	readonly unzipFails?: boolean;
	/** Every read takes `ms`, once npm has run `runs` times. */
	readonly slow?: { readonly runs: number; readonly ms: number };
	readonly token?: null;
	/** The `identity-registries` input, decoded. */
	readonly identities?: Readonly<Record<string, string>>;
	/** What `latest` is, by `key(name, "latest", registry)`; a registry has no `latest` otherwise. */
	readonly latest?: Readonly<Record<string, string>>;
	/** A write of a credential into npm's configuration fails. */
	readonly credentialUnwritable?: boolean;
	/** The runner refuses an identity token. */
	readonly mintFails?: boolean;
	readonly npmrc?: string;
}

export const key = (name: string, version = "1.0.0", registry = NPMJS): string =>
	// As a server would take the address: the host's case, a default port and a trailing slash make no other registry.
	`${new URL(registry).href.replace(/\/+$/u, "")} ${name}@${version}`;

export interface Recorded {
	readonly events: Array<PlanEvent>;
	readonly lines: Array<LogLine>;
	readonly npm: Array<NpmRun>;
	/** `redirect` is what the fetch client was told to do with a 3xx; absent means follow. */
	readonly requests: Array<{
		readonly url: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly redirect: string | undefined;
	}>;
	/** Every value registered as a mask. */
	readonly masked: Array<string>;
	/** Everything written into an npm user configuration, in order. */
	readonly configWrites: Array<string>;
	/** Reads, mints, masks and npm runs, in the order they happened. */
	readonly order: Array<string>;
	/** Every registry read, with the time it was made. */
	readonly reads: Array<{ readonly key: string; readonly at: number }>;
}

/** The step over the world, and what it did. */
export const arrange = (plan: ReturnType<typeof release>, world: World = {}) => {
	const recorded: Recorded = {
		events: [],
		lines: [],
		npm: [],
		requests: [],
		reads: [],
		masked: [],
		order: [],
		configWrites: [],
	};
	const held = new Map<string, { integrity?: string; visibleAt: number }>(
		Object.entries(world.registry ?? {}).map(([name, entry]) => [name, { ...entry, visibleAt: 0 }]),
	);
	const files = { ...plan.files, ...world.files };

	const registry = NpmRegistry.layerTest({
		version: (name, version, target) =>
			Effect.gen(function* () {
				const at = yield* Clock.currentTimeMillis;
				const id = key(name, version, target?.registry ?? NPMJS);
				recorded.reads.push({ key: id, at });
				recorded.order.push(`read ${id}`);
				if (world.slow !== undefined && recorded.npm.length >= world.slow.runs) yield* Effect.sleep(world.slow.ms);
				if (world.unreadable?.includes(id) === true) {
					return yield* new RegistryReadError({ kind: "status", package: name, registry: NPMJS, status: 503 });
				}
				if (version === "latest") {
					return Option.map(Option.fromUndefinedOr(world.latest?.[id]), (latest) =>
						PublishedVersion.make({ name, version: latest }),
					);
				}
				const entry = held.get(id);
				if (entry === undefined || entry.visibleAt > at) return Option.none();
				return Option.some(
					PublishedVersion.make({
						name,
						version,
						...(entry.integrity === undefined
							? {}
							: { integrity: entry.integrity as NonNullable<PublishedVersion["integrity"]> }),
					}),
				);
			}),
	});

	const spawner = Layer.effect(
		ChildProcessSpawner.ChildProcessSpawner,
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			return ChildProcessSpawner.make((command) =>
				Effect.gen(function* () {
					if (command._tag !== "StandardCommand") return yield* Effect.die("a pipeline");
					// npm's arguments and environment here are plain strings.
					const argv = command.args as ReadonlyArray<string>;
					const path = argv[1] ?? "";
					const url = argv[argv.indexOf("--registry") + 1] ?? "";
					const file = path.slice(path.lastIndexOf("/") + 1);
					const env = (command.options.env ?? {}) as Readonly<Record<string, string | undefined>>;
					const userconfig = yield* fs.readFileString(env.npm_config_userconfig ?? "").pipe(Effect.orDie);
					recorded.npm.push({ command: command.command, argv, cwd: command.options.cwd, env, userconfig });
					recorded.order.push(`npm ${file} ${url}`);
					const answer = world.npm?.[`${file} ${url}`] ?? world.npm?.[file] ?? {};
					const bytes = yield* fs.readFileString(path).pipe(Effect.orDie);
					const manifest = JSON.parse(bytes) as { readonly name: string; readonly version: string };
					const lands = answer.lands ?? (answer.stderr === undefined ? "same" : "nothing");
					const now = yield* Clock.currentTimeMillis;
					if (lands !== "nothing") {
						held.set(key(manifest.name, manifest.version, url), {
							integrity: integrityOf(lands === "same" ? bytes : "other bytes"),
							visibleAt: now + (answer.after ?? 0),
						});
					}
					const text = (value: string) => (value === "" ? Stream.empty : Stream.make(new TextEncoder().encode(value)));
					const stderr = answer.stderr ?? "";
					return ChildProcessSpawner.makeHandle({
						pid: ChildProcessSpawner.ProcessId(1),
						stdin: Sink.drain,
						stdout: Stream.empty,
						stderr: text(stderr),
						all: text(stderr),
						getInputFd: () => Sink.drain,
						getOutputFd: () => Stream.empty,
						exitStatus:
							answer.hangs === true
								? Effect.never
								: Effect.succeed({
										_tag: "Exited",
										code: ChildProcessSpawner.ExitCode(answer.stderr === undefined ? 0 : 1),
									}),
						exitCode:
							answer.hangs === true
								? Effect.never
								: Effect.succeed(ChildProcessSpawner.ExitCode(answer.stderr === undefined ? 0 : 1)),
						isRunning: Effect.succeed(false),
						kill: () => Effect.void,
						unref: Effect.succeed(Effect.void),
					});
				}),
			);
		}),
	);

	const installer = Layer.unwrap(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			return ToolInstaller.layerTest({
				extractZip: (archive, options) =>
					Effect.gen(function* () {
						if (world.unzipFails === true) {
							return yield* new ToolInstallerError({ reason: "extractFailed", subject: archive });
						}
						const destination = options?.destination ?? "/unpacked";
						yield* fs.makeDirectory(destination, { recursive: true }).pipe(Effect.orDie);
						for (const [name, content] of Object.entries(files)) {
							yield* fs.writeFileString(`${destination}/${name}`, content).pipe(Effect.orDie);
						}
						return destination;
					}),
			});
		}),
	);

	const http = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request, url) =>
			Effect.gen(function* () {
				const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
				const redirect = Option.getOrUndefined(init)?.redirect;
				recorded.requests.push({ url: url.toString(), headers: { ...request.headers }, redirect });
				const answered =
					world.http?.(url.toString()) ??
					(url.host === "api.example.test"
						? new Response(null, { status: 302, headers: { location: SIGNED } })
						: new Response("zip bytes", { status: 200 }));
				return HttpClientResponse.fromWeb(request, answered);
			}),
		),
	);

	// The memory filesystem, noting what goes into npm's user configuration.
	const watched = Layer.effect(
		FileSystem.FileSystem,
		Effect.map(
			FileSystem.FileSystem,
			(fs): FileSystem.FileSystem => ({
				...fs,
				writeFileString: (path, data, options) => {
					if (!path.endsWith("/userconfig")) return fs.writeFileString(path, data, options);
					// A directory cannot be written as a file, so this fails as a real write does.
					if (world.credentialUnwritable === true && data.includes("_authToken")) {
						return fs.writeFileString("/runner/temp", data, options);
					}
					recorded.configWrites.push(data);
					return fs.writeFileString(path, data, options);
				},
			}),
		),
	).pipe(Layer.provide(MemoryFileSystem.layerWith({ "/runner/temp/.keep": "" })));
	const platform = Layer.mergeAll(watched, Path.layer);
	const layer = Layer.mergeAll(registry, spawner, installer, http).pipe(
		Layer.provideMerge(platform),
		Layer.merge(
			Layer.mergeAll(
				NodeCrypto.layerDigest,
				reporterRecordingLayer(recorded.events),
				ActionOutputs.layerTest({
					setSecret: (value) =>
						Effect.sync(() => {
							recorded.masked.push(value);
							recorded.order.push(`mask ${value}`);
						}),
				}),
				OidcTokenIssuer.layerTest({
					token: (audience) =>
						world.mintFails === true
							? Effect.fail(new OidcTokenError({ reason: "refused", status: 403 }))
							: Effect.sync(() => {
									recorded.order.push(`mint ${audience}`);
									return Redacted.make(IDENTITY_TOKEN);
								}),
				}),
				captureLogger(recorded.lines),
				ActionEnvironment.layerTest({
					GITHUB_API_URL: "https://api.example.test",
					GITHUB_REPOSITORY: "okfit/okfit",
				}),
			),
		),
	);

	const effect = runPublish(plan.publish, {
		tempDirectory: "/runner/temp",
		environment: { PATH: "/usr/bin", ...world.environment },
		os: "Linux",
		pathPrepends: ["/tools/npm/bin", "/tools/node/bin"],
		identityRegistries: new Map(Object.entries(world.identities ?? {})),
		token: world.token === null ? Option.none() : Option.some(Redacted.make(JOB_TOKEN)),
		...(world.npmrc === undefined ? {} : { npmrc: world.npmrc }),
	}).pipe(Effect.provide(layer));

	return { effect, recorded };
};

/** Turns the test clock until `fiber` ends; answers how much time passed. */
export const turn = <A, E>(fiber: Fiber.Fiber<A, E>, step: Duration.Input = "1 second") =>
	Effect.gen(function* () {
		for (let turns = 0; turns < 2000 && fiber.pollUnsafe() === undefined; turns++) {
			yield* TestClock.adjust(step);
		}
		return yield* Fiber.join(fiber);
	});

/** Runs the arranged step to its end under the test clock. */
export const run = (plan: ReturnType<typeof release>, world?: World) =>
	Effect.gen(function* () {
		const { effect, recorded } = arrange(plan, world);
		const outcomes = yield* turn(yield* Effect.forkChild(effect));
		return { outcomes, ...recorded };
	});

/** An outcome as one line: `name@registry conclusion reason`. */
export const line = (outcome: {
	readonly name: string;
	readonly registry: string;
	readonly conclusion: string;
	readonly reason?: string;
}): string =>
	`${outcome.name}${outcome.registry === NPMJS ? "" : `@${outcome.registry}`} ${outcome.conclusion}${outcome.reason === undefined ? "" : ` ${outcome.reason}`}`;
