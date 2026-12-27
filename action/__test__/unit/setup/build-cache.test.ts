import { createHash } from "node:crypto";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { ActionCacheHit, ActionCacheOptions } from "@effected/github-actions";
import { ActionCache, ActionCacheError, ActionEnvironment, TestActionCacheService } from "@effected/github-actions";
import type { Context, Scope } from "effect";
import { Cause, Effect, Exit, FileSystem, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { PlanCache, SetupBuild } from "../../../src/contract/setup.js";
import type { BuildIdentity, BuildRequest } from "../../../src/setup/build-cache.js";
import {
	BuildCache,
	buildDigest,
	buildKey,
	buildRung,
	generationOf,
	imageOf,
	keyFits,
} from "../../../src/setup/build-cache.js";
import type { CacheProblem } from "../../../src/setup/dependency-cache.js";
import { RESTORE_DEADLINE, SAVE_DEADLINE } from "../../../src/setup/dependency-cache.js";
import { runnerPath } from "../../utils/runner-path.js";

const linux = { platform: "linux", arch: "x64" } as const;

/** A tool with every field that is in the digest. */
const toolOf = (fields: Partial<ConstructorParameters<typeof SetupBuild>[0]> = {}) =>
	new SetupBuild({
		kind: "build",
		name: "kcov",
		version: "43",
		build: "make install",
		check: '"$SILK_TOOL_PREFIX/bin/kcov" --version',
		path: ["bin"],
		env: { B_HOME: { value: "1" }, A_BIN: { path: "bin/kcov" } },
		...fields,
	});

/** The canonical text the digest is made of, written out by hand for `toolOf()`. */
const CANONICAL =
	'{"build":"make install","check":"\\"$SILK_TOOL_PREFIX/bin/kcov\\" --version","env":{"A_BIN":{"path":"bin/kcov"},"B_HOME":{"value":"1"}},"path":["bin"]}';

/** The 16-character digest of `text`, by node's own sha256. */
const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

const identityOf = (fields: Partial<BuildIdentity> = {}): BuildIdentity => ({
	namespace: "main",
	platform: "linux",
	arch: "x64",
	image: "ubuntu24",
	name: "kcov",
	version: "43",
	digest: sha(CANONICAL),
	...fields,
});

describe("the digest of what builds a tool", () => {
	it("is the first 16 hex characters of the sha256 of one JSON of build, check, path and env, the env keys sorted", () => {
		assert.strictEqual(buildDigest(toolOf()), sha(CANONICAL));
		assert.match(buildDigest(toolOf()), /^[0-9a-f]{16}$/u);
	});

	it("is the same for a tool that differs only in the order of its env keys", () => {
		const reordered = toolOf({ env: { A_BIN: { path: "bin/kcov" }, B_HOME: { value: "1" } } });
		assert.strictEqual(buildDigest(reordered), buildDigest(toolOf()));
	});

	it("is the same for an env or path left out and written empty", () => {
		assert.strictEqual(
			buildDigest(toolOf({ env: {}, path: [] })),
			buildDigest(
				new SetupBuild({ kind: "build", name: "kcov", version: "43", build: "make install", check: toolOf().check }),
			),
		);
	});

	for (const [what, other] of [
		["one more character in build", toolOf({ build: "make install " })],
		["one character changed in check", toolOf({ check: '"$SILK_TOOL_PREFIX/bin/kcov" --versio' })],
		["a path in another order or another entry", toolOf({ path: ["bin", "lib"] })],
		[
			"an env value that is a value and not a path",
			toolOf({ env: { A_BIN: { value: "bin/kcov" }, B_HOME: { value: "1" } } }),
		],
		["an env value that changed", toolOf({ env: { A_BIN: { path: "bin/kcov" }, B_HOME: { value: "2" } } })],
		["an env name that changed", toolOf({ env: { A_BIN: { path: "bin/kcov" }, C_HOME: { value: "1" } } })],
	] as const) {
		it(`differs for ${what}`, () => {
			assert.notStrictEqual(buildDigest(other), buildDigest(toolOf()));
		});
	}

	it("does not hold the deadline of a build", () => {
		assert.strictEqual(buildDigest(toolOf({ timeoutSeconds: 60 })), buildDigest(toolOf()));
	});
});

describe("the runner image", () => {
	it("is ImageOS when it is set", () => assert.strictEqual(imageOf({ ImageOS: "ubuntu24" }), "ubuntu24"));
	it("is none when ImageOS is unset", () => assert.strictEqual(imageOf({}), "none"));
	it("is none when ImageOS is empty", () => assert.strictEqual(imageOf({ ImageOS: "" }), "none"));
});

describe("the key and the restore key", () => {
	it("is <namespace>-build-<platform>-<arch>-<image>-<name>@<version>-<digest>-<generation>, to the byte", () => {
		assert.strictEqual(buildKey(identityOf(), "3e8"), `main-build-linux-x64-ubuntu24-kcov@43-${sha(CANONICAL)}-3e8`);
		assert.strictEqual(buildKey(identityOf(), "3e8"), "main-build-linux-x64-ubuntu24-kcov@43-b1af0e99695c246f-3e8");
	});

	it("has one restore key, the first seven segments and the separator", () => {
		assert.strictEqual(buildRung(identityOf()), `main-build-linux-x64-ubuntu24-kcov@43-${sha(CANONICAL)}-`);
		assert.isTrue(buildKey(identityOf(), "3e8").startsWith(buildRung(identityOf())));
		assert.isTrue(buildKey(identityOf(), "ffffffffff").startsWith(buildRung(identityOf())));
	});

	it("writes the generation as lower-case hex of the milliseconds", () => {
		assert.strictEqual(generationOf(1000), "3e8");
		assert.strictEqual(generationOf(1_786_000_000_123), (1_786_000_000_123).toString(16));
		assert.strictEqual(generationOf(1500.9), "5dc");
		assert.strictEqual(generationOf(0), "0");
	});

	it("never lets rust@1.92.0's restore key match rust@1.92.0-beta.1's entry", () => {
		const release = identityOf({ name: "rust", version: "1.92.0" });
		const beta = identityOf({ name: "rust", version: "1.92.0-beta.1" });
		assert.include(buildKey(beta, "3e8"), "rust@1.92.0%2Dbeta.1");
		assert.isFalse(buildKey(beta, "3e8").startsWith(buildRung(release)));
		assert.isFalse(buildKey(release, "3e8").startsWith(buildRung(beta)));
	});

	it("never lets a release's restore key match a pre-release whose version holds the release's own digest", () => {
		// The digest follows the version in a rung, so only a version that spells `-<digest>-` can be matched by it raw.
		const digest = sha(CANONICAL);
		const release = identityOf({ name: "rust", version: "1.92.0" });
		const tricky = identityOf({ name: "rust", version: `1.92.0-${digest}-x` });
		assert.isFalse(buildKey(tricky, "3e8").startsWith(buildRung(release)));
		// The control, a real key spelled raw: the release's rung IS its prefix, which is what the encoding prevents.
		const raw = `main-build-linux-x64-ubuntu24-rust@${tricky.version}-${digest}-3e8`;
		assert.isTrue(raw.startsWith(buildRung(release)));
		assert.include(buildKey(tricky, "3e8"), `rust@1.92.0%2D${digest}%2Dx-`);
	});

	it("never lets a name that holds a dash meet a shorter name", () => {
		const long = identityOf({ name: "tool-extra", version: "1" });
		const short = identityOf({ name: "tool", version: "1" });
		assert.isFalse(buildKey(long, "3e8").startsWith(buildRung(short)));
		assert.isFalse(buildKey(short, "3e8").startsWith(buildRung(long)));
	});

	it("never lets a tool whose build text changed by one character find the old tree", () => {
		const before = identityOf({ digest: buildDigest(toolOf()) });
		const after = identityOf({ digest: buildDigest(toolOf({ build: "make install!" })) });
		assert.isFalse(buildKey(after, "3e8").startsWith(buildRung(before)));
		assert.isFalse(buildKey(before, "3e8").startsWith(buildRung(after)));
	});

	it("keeps each namespace, platform, architecture and image apart", () => {
		for (const other of [
			identityOf({ namespace: "main2" }),
			identityOf({ platform: "darwin" }),
			identityOf({ arch: "arm64" }),
			identityOf({ image: "ubuntu22" }),
			identityOf({ image: "none" }),
			// A namespace and an image with the dash the encoding exists for.
			identityOf({ image: "ubuntu24-extra" }),
		]) {
			assert.isFalse(buildKey(other, "3e8").startsWith(buildRung(identityOf())), JSON.stringify(other));
		}
		assert.isFalse(
			buildKey(identityOf({ image: "ubuntu24" }), "3e8").startsWith(buildRung(identityOf({ image: "ubuntu24-extra" }))),
		);
	});
});

interface RestoreCall {
	readonly paths: ReadonlyArray<string>;
	readonly key: string;
	readonly restoreKeys: ReadonlyArray<string> | undefined;
	readonly options: ActionCacheOptions | undefined;
}

interface SaveCall {
	readonly paths: ReadonlyArray<string>;
	readonly key: string;
	readonly options: ActionCacheOptions | undefined;
}

/** The kit's `ActionCache` double, recording each call and answering as the test says. */
const recordingCache = (
	answers: {
		readonly restore?: (call: RestoreCall) => Effect.Effect<Option.Option<ActionCacheHit>, ActionCacheError>;
		readonly save?: (call: SaveCall) => Effect.Effect<"written" | "exists", ActionCacheError>;
	} = {},
) => {
	const restores: Array<RestoreCall> = [];
	const saves: Array<SaveCall> = [];
	const layer = ActionCache.layerTest({
		// The kit takes the restore keys inside the options (`ActionCacheRestoreOptions`); the recording keeps them apart,
		// so an assertion on `options` sees only the time bounds.
		restore: (paths, key, options) =>
			Effect.suspend(() => {
				const { restoreKeys, ...bounds } = options ?? {};
				const call = {
					paths,
					key: typeof key === "string" ? key : key.key,
					restoreKeys,
					options: options === undefined ? undefined : bounds,
				};
				restores.push(call);
				return answers.restore === undefined ? Effect.succeed(Option.none()) : answers.restore(call);
			}),
		save: (paths, key, options) =>
			Effect.suspend(() => {
				const call = { paths, key: typeof key === "string" ? key : key.key, options };
				saves.push(call);
				return answers.save === undefined ? Effect.succeed("written" as const) : answers.save(call);
			}),
	});
	return { layer, restores, saves };
};

const request = (cache: PlanCache, over: Partial<BuildRequest> = {}): BuildRequest => ({
	cache,
	tool: toolOf(),
	host: linux,
	environment: { ImageOS: "ubuntu24" },
	prefix: "/runner/toolcache/silk-build/kcov/43/x64",
	...over,
});

const both = new PlanCache({ write: "main", read: ["main", "pr.12"] });

/** The service over a recording `ActionCache`. */
const overStub = <A, E, R>(
	cache: ReturnType<typeof recordingCache>,
	use: (service: Context.Service.Shape<typeof BuildCache>) => Effect.Effect<A, E, R>,
) => Effect.flatMap(BuildCache, use).pipe(Effect.provide(BuildCache.layerActions.pipe(Layer.provide(cache.layer))));

const problem = (found: Option.Option<CacheProblem>): CacheProblem => {
	assert.isTrue(Option.isSome(found), "expected a problem");
	if (Option.isNone(found)) throw new Error("unreachable");
	return found.value;
};

describe("BuildCache over a recording ActionCache", () => {
	it.effect("a miss: the keys are the write namespace's identity first and then each read namespace's, once", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(1000);
			const cache = recordingCache();
			const restored = yield* overStub(cache, (service) => service.restore(request(both)));
			assert.strictEqual(restored.outcome, "miss");
			assert.isTrue(Option.isNone(restored.problem));
			const digest = buildDigest(toolOf());
			const identity = (namespace: string) => identityOf({ namespace, digest });
			assert.deepStrictEqual(restored.key, Option.some(buildKey(identity("main"), "3e8")));
			assert.strictEqual(cache.restores.length, 1);
			assert.deepStrictEqual(cache.restores[0], {
				paths: [ActionCache.literalPath("/runner/toolcache/silk-build/kcov/43/x64")],
				key: buildKey(identity("main"), "3e8"),
				restoreKeys: [buildRung(identity("main")), buildRung(identity("pr.12"))],
				options: { timeout: RESTORE_DEADLINE },
			});
			assert.strictEqual(cache.saves.length, 0);
		}),
	);

	it.effect("restore: false builds afresh and gives a key to save under", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(1000);
			const cache = recordingCache();
			const restored = yield* overStub(cache, (service) =>
				service.restore(request(new PlanCache({ write: "main", read: [], restore: false }))),
			);
			assert.strictEqual(cache.restores.length, 0);
			assert.strictEqual(restored.outcome, "off");
			assert.isTrue(Option.isNone(restored.problem));
			assert.deepStrictEqual(restored.key, Option.some(buildKey(identityOf({ digest: buildDigest(toolOf()) }), "3e8")));
		}),
	);

	it.effect("reads the namespaces in the plan's order after the write namespace, whatever the read list says", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* overStub(cache, (service) =>
				service.restore(request(new PlanCache({ write: "w", read: ["b", "w", "a"] }))),
			);
			const digest = buildDigest(toolOf());
			assert.deepStrictEqual(
				cache.restores[0]?.restoreKeys,
				["w", "b", "a"].map((namespace) => buildRung(identityOf({ namespace, digest }))),
			);
		}),
	);

	it.effect("a plan with no write answers no key, and the first read namespace stands in for the primary key", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(2000);
			const cache = recordingCache();
			const restored = yield* overStub(cache, (service) =>
				service.restore(request(new PlanCache({ read: ["pr.12", "main"] }))),
			);
			assert.isTrue(Option.isNone(restored.key));
			assert.strictEqual(
				cache.restores[0]?.key,
				buildKey(identityOf({ namespace: "pr.12", digest: buildDigest(toolOf()) }), "7d0"),
			);
		}),
	);

	it.effect("the image of the runner is in the identity, none when it names none", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* overStub(cache, (service) =>
				Effect.gen(function* () {
					yield* service.restore(request(both, { environment: {} }));
					yield* service.restore(request(both, { environment: { ImageOS: "" } }));
					yield* service.restore(request(both, { environment: { ImageOS: "macos15" } }));
				}),
			);
			const keys = cache.restores.map((call) => call.restoreKeys?.[0]);
			assert.include(keys[0], "-none-");
			assert.strictEqual(keys[0], keys[1]);
			assert.include(keys[2], "-macos15-");
		}),
	);

	it.effect(
		"a restore that fails is a miss with the closed problem: the reason and the status, nothing the backend said",
		() =>
			Effect.gen(function* () {
				const cache = recordingCache({
					restore: () => Effect.fail(new ActionCacheError({ reason: "refused", status: 403, detail: "secret-body" })),
				});
				const restored = yield* overStub(cache, (service) => service.restore(request(both)));
				assert.strictEqual(restored.outcome, "miss");
				assert.deepStrictEqual(problem(restored.problem), { operation: "restore", reason: "refused", status: 403 });
				assert.notInclude(JSON.stringify(restored), "secret-body");
				// The key a rebuilt tree is saved under is still made.
				assert.isTrue(Option.isSome(restored.key));
			}),
	);

	it.effect(
		"a restore that fails misconfigured answers no key, so nothing is saved and the one warning is the restore's",
		() =>
			Effect.gen(function* () {
				const cache = recordingCache({ restore: () => Effect.fail(new ActionCacheError({ reason: "misconfigured" })) });
				const restored = yield* overStub(cache, (service) => service.restore(request(both)));
				assert.strictEqual(restored.outcome, "miss");
				assert.deepStrictEqual(problem(restored.problem), { operation: "restore", reason: "misconfigured" });
				assert.isTrue(Option.isNone(restored.key));
				// The control: every other reason keeps its key, so the rebuilt tree is saved.
				for (const reason of ["unreachable", "refused", "archiveFailed", "transferFailed", "timedOut"] as const) {
					const other = recordingCache({ restore: () => Effect.fail(new ActionCacheError({ reason })) });
					const answered = yield* overStub(other, (service) => service.restore(request(both)));
					assert.isTrue(Option.isSome(answered.key), reason);
				}
			}),
	);

	describe("a key of 512 characters", () => {
		const NOW = 1_786_000_000_000;
		/** The runner image that makes the write namespace's key exactly this long. */
		const imageFor = (length: number): string => {
			const digest = buildDigest(toolOf());
			const base = buildKey(identityOf({ digest, image: "i" }), generationOf(NOW)).length;
			return "i".repeat(1 + length - base);
		};

		it("is the longest the cache accepts: keyFits, and the key is as long as asked", () => {
			const digest = buildDigest(toolOf());
			const fits = identityOf({ digest, image: imageFor(512) });
			assert.strictEqual(buildKey(fits, generationOf(NOW)).length, 512);
			assert.isTrue(keyFits(fits, generationOf(NOW)));
			assert.isFalse(keyFits(identityOf({ digest, image: imageFor(513) }), generationOf(NOW)));
		});

		it.effect("fits: the restore is asked and works as before, with its key", () =>
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW);
				const cache = recordingCache();
				const restored = yield* overStub(cache, (service) =>
					service.restore(request(both, { environment: { ImageOS: imageFor(512) } })),
				);
				assert.strictEqual(restored.outcome, "miss");
				assert.isTrue(Option.isNone(restored.problem));
				assert.strictEqual(Option.getOrThrow(restored.key).length, 512);
				assert.strictEqual(cache.restores.length, 1);
			}),
		);

		it.effect(
			"one over: a miss with the problem keyTooLong, no key, nothing asked of the cache and nothing named",
			() =>
				Effect.gen(function* () {
					yield* TestClock.setTime(NOW);
					const cache = recordingCache();
					const image = imageFor(513);
					const restored = yield* overStub(cache, (service) =>
						service.restore(request(both, { environment: { ImageOS: image } })),
					);
					assert.strictEqual(restored.outcome, "miss");
					assert.deepStrictEqual(problem(restored.problem), { operation: "key", reason: "keyTooLong" });
					assert.isTrue(Option.isNone(restored.key));
					assert.strictEqual(cache.restores.length, 0);
					assert.strictEqual(cache.saves.length, 0);
					assert.notInclude(JSON.stringify(restored), image);
				}),
		);

		it.effect("a read namespace whose rung is the one past the limit is refused too, before anything is asked", () =>
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW);
				const cache = recordingCache();
				// The write namespace's key (an 11 character generation) fits; the longer namespace's rung at generation 0 does not.
				const write = "w";
				const read = "r".repeat(40);
				const digest = buildDigest(toolOf());
				let image = "i";
				while (keyFits(identityOf({ namespace: read, digest, image: `${image}i` }), "0")) image += "i";
				assert.isTrue(keyFits(identityOf({ namespace: write, digest, image }), generationOf(NOW)));
				const restored = yield* overStub(cache, (service) =>
					service.restore(request(new PlanCache({ write, read: [read] }), { environment: { ImageOS: `${image}i` } })),
				);
				assert.deepStrictEqual(problem(restored.problem), { operation: "key", reason: "keyTooLong" });
				assert.strictEqual(cache.restores.length, 0);
			}),
		);
	});

	it.effect("a restore that times out is a miss with the problem timedOut and no status", () =>
		Effect.gen(function* () {
			const cache = recordingCache({ restore: () => Effect.fail(new ActionCacheError({ reason: "timedOut" })) });
			const restored = yield* overStub(cache, (service) => service.restore(request(both)));
			assert.strictEqual(restored.outcome, "miss");
			assert.deepStrictEqual(problem(restored.problem), { operation: "restore", reason: "timedOut" });
		}),
	);

	it.effect("any hit is a hit, whether the service names its key or not", () =>
		Effect.gen(function* () {
			for (const matchedKey of [Option.none<string>(), Option.some("anything")]) {
				const cache = recordingCache({
					restore: () => Effect.succeed(Option.some({ matchedKey, exact: false } satisfies ActionCacheHit)),
				});
				const restored = yield* overStub(cache, (service) => service.restore(request(both)));
				assert.strictEqual(restored.outcome, "hit");
				assert.isTrue(Option.isNone(restored.problem));
			}
		}),
	);

	it.effect(
		"save is given the prefix escaped, the key and the ten-minute deadline, and answers what the kit says",
		() =>
			Effect.gen(function* () {
				const cache = recordingCache({ save: () => Effect.succeed("exists") });
				const odd = "/runner/tool[1]/cache*/silk-build/kcov/43/x64";
				const saved = yield* overStub(cache, (service) => service.save(odd, "some-key"));
				assert.strictEqual(saved, "exists");
				assert.deepStrictEqual(cache.saves, [
					{ paths: [ActionCache.literalPath(odd)], key: "some-key", options: { timeout: SAVE_DEADLINE } },
				]);
				assert.notStrictEqual(ActionCache.literalPath(odd), odd);
			}),
	);

	it.effect("a restore is given the prefix escaped too, so the entry's version is the save's", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const odd = "/runner/tool[1]/cache*/silk-build/kcov/43/x64";
			yield* overStub(cache, (service) => service.restore(request(both, { prefix: odd })));
			assert.deepStrictEqual(cache.restores[0]?.paths, [ActionCache.literalPath(odd)]);
		}),
	);

	it.effect("a save the service refuses is a problem, a save that times out is one, and neither fails", () =>
		Effect.gen(function* () {
			const refused = recordingCache({
				save: () => Effect.fail(new ActionCacheError({ reason: "refused", status: 429, detail: "secret-body" })),
			});
			const first = yield* overStub(refused, (service) => service.save("/p", "k"));
			assert.deepStrictEqual(first, { operation: "save", reason: "refused", status: 429 });
			assert.notInclude(JSON.stringify(first), "secret-body");
			const slow = recordingCache({ save: () => Effect.fail(new ActionCacheError({ reason: "timedOut" })) });
			assert.deepStrictEqual(yield* overStub(slow, (service) => service.save("/p", "k")), {
				operation: "save",
				reason: "timedOut",
			});
		}),
	);

	it.effect("the generation is read once, when the key is made, and is the key's last segment", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(5000);
			const cache = recordingCache();
			const restored = yield* overStub(cache, (service) => service.restore(request(both)));
			yield* TestClock.setTime(9000);
			assert.isTrue(Option.getOrThrow(restored.key).endsWith(`-${generationOf(5000)}`));
			assert.strictEqual(Option.getOrThrow(restored.key), cache.restores[0]?.key);
		}),
	);

	it.effect("an unstubbed double dies instead of answering", () =>
		Effect.gen(function* () {
			const layer = BuildCache.layerTest();
			const exit = yield* Effect.exit(
				Effect.flatMap(BuildCache, (service) => service.restore(request(both))).pipe(Effect.provide(layer)),
			);
			assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause));
			const save = yield* Effect.exit(
				Effect.flatMap(BuildCache, (service) => service.save("/p", "k")).pipe(Effect.provide(layer)),
			);
			assert.isTrue(Exit.isFailure(save) && Cause.hasDies(save.cause));
		}),
	);
});

/**
 * The service over the kit's real `ActionCache` and its in-memory Actions cache service: real `tar`, the protocol, the
 * version derived from the path list, the `409` of a second reserve and the prefix match with the newest entry first.
 */
const withService = <A, E>(
	use: (
		service: Context.Service.Shape<typeof BuildCache>,
		fs: FileSystem.FileSystem,
		directory: string,
		entries: () => ReadonlyArray<{ readonly key: string }>,
	) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-build-cache-" }));
			const workspace = `${directory}/work`;
			yield* fs.makeDirectory(workspace);
			const service = yield* TestActionCacheService.make();
			const layer = BuildCache.layerActions.pipe(
				Layer.provide(
					ActionCache.layer.pipe(
						Layer.provide(
							// `tar` runs with the workspace as its root, so it has to exist; the tree is outside it, as on a runner.
							Layer.mergeAll(
								ActionEnvironment.layerTest({ ...service.env, ...runnerPath, GITHUB_WORKSPACE: workspace }),
								service.httpClient,
								NodeServices.layer,
							),
						),
					),
				),
			);
			return yield* Effect.flatMap(BuildCache, (built) => use(built, fs, directory, service.entries)).pipe(
				Effect.provide(layer),
			);
		}),
	).pipe(Effect.provide(NodeServices.layer));

/** Writes a tree into `prefix`: one file holding `content`. */
const plant = (fs: FileSystem.FileSystem, prefix: string, content: string) =>
	Effect.gen(function* () {
		yield* fs.remove(prefix, { recursive: true, force: true });
		yield* fs.makeDirectory(`${prefix}/bin`, { recursive: true });
		yield* fs.writeFileString(`${prefix}/bin/tool`, content);
	});

const read = (fs: FileSystem.FileSystem, prefix: string) =>
	fs.readFileString(`${prefix}/bin/tool`).pipe(Effect.orElseSucceed(() => "<absent>"));

describe("BuildCache over the kit's cache service", () => {
	it.effect("a miss, then a save that is written and a second save of the same key that exists", () =>
		withService((service, fs, directory, entries) =>
			Effect.gen(function* () {
				const prefix = `${directory}/silk-build/kcov/43/x64`;
				yield* TestClock.setTime(1000);
				const restored = yield* service.restore(request(both, { prefix }));
				assert.strictEqual(restored.outcome, "miss");
				assert.deepStrictEqual(entries(), []);
				yield* plant(fs, prefix, "built");
				const key = Option.getOrThrow(restored.key);
				assert.strictEqual(yield* service.save(prefix, key), "written");
				assert.deepStrictEqual(
					entries().map((entry) => entry.key),
					[key],
				);
				assert.strictEqual(yield* service.save(prefix, key), "exists");
				assert.strictEqual(entries().length, 1);
			}),
		),
	);

	it.effect("a hit from the write namespace restores the tree to where it was", () =>
		withService((service, fs, directory) =>
			Effect.gen(function* () {
				const prefix = `${directory}/silk-build/kcov/43/x64`;
				yield* TestClock.setTime(1000);
				const first = yield* service.restore(request(both, { prefix }));
				yield* plant(fs, prefix, "from main");
				assert.strictEqual(yield* service.save(prefix, Option.getOrThrow(first.key)), "written");
				yield* fs.remove(prefix, { recursive: true });
				yield* TestClock.setTime(2000);
				const second = yield* service.restore(request(both, { prefix }));
				assert.strictEqual(second.outcome, "hit");
				assert.isTrue(Option.isNone(second.problem));
				assert.strictEqual(yield* read(fs, prefix), "from main");
				// The key of the second run is newer than the entry it restored.
				assert.notStrictEqual(second.key, first.key);
			}),
		),
	);

	it.effect("a hit from the second read namespace when the first has none", () =>
		withService((service, fs, directory, entries) =>
			Effect.gen(function* () {
				const prefix = `${directory}/silk-build/kcov/43/x64`;
				yield* TestClock.setTime(1000);
				const writer = yield* service.restore(request(new PlanCache({ write: "other", read: [] }), { prefix }));
				yield* plant(fs, prefix, "from other");
				yield* service.save(prefix, Option.getOrThrow(writer.key));
				yield* fs.remove(prefix, { recursive: true });
				yield* TestClock.setTime(2000);
				const restored = yield* service.restore(
					request(new PlanCache({ write: "main", read: ["pr.12", "other"] }), { prefix }),
				);
				assert.strictEqual(restored.outcome, "hit");
				assert.strictEqual(yield* read(fs, prefix), "from other");
				assert.strictEqual(entries().length, 1);
			}),
		),
	);

	it.effect("the first namespace that has an entry wins, even over a newer entry of a later one", () =>
		withService((service, fs, directory) =>
			Effect.gen(function* () {
				const prefix = `${directory}/silk-build/kcov/43/x64`;
				for (const [at, namespace, content] of [
					[1000, "pr.12", "from pr.12"],
					[2000, "other", "from other"],
				] as const) {
					yield* TestClock.setTime(at);
					const writer = yield* service.restore(request(new PlanCache({ write: namespace, read: [] }), { prefix }));
					yield* plant(fs, prefix, content);
					yield* service.save(prefix, Option.getOrThrow(writer.key));
				}
				yield* fs.remove(prefix, { recursive: true });
				yield* TestClock.setTime(3000);
				const restored = yield* service.restore(
					request(new PlanCache({ write: "main", read: ["pr.12", "other"] }), { prefix }),
				);
				assert.strictEqual(restored.outcome, "hit");
				assert.strictEqual(yield* read(fs, prefix), "from pr.12");
			}),
		),
	);

	it.effect("two entries of one identity restore the later one", () =>
		withService((service, fs, directory, entries) =>
			Effect.gen(function* () {
				const prefix = `${directory}/silk-build/kcov/43/x64`;
				for (const [at, content] of [
					[1000, "older"],
					[2000, "newer"],
				] as const) {
					yield* TestClock.setTime(at);
					const restored = yield* service.restore(request(both, { prefix }));
					yield* plant(fs, prefix, content);
					assert.strictEqual(yield* service.save(prefix, Option.getOrThrow(restored.key)), "written");
				}
				assert.strictEqual(entries().length, 2);
				yield* fs.remove(prefix, { recursive: true });
				yield* TestClock.setTime(3000);
				const restored = yield* service.restore(request(both, { prefix }));
				assert.strictEqual(restored.outcome, "hit");
				assert.strictEqual(yield* read(fs, prefix), "newer");
			}),
		),
	);

	it.effect("an entry of another build text, another image or another version is not found", () =>
		withService((service, fs, directory) =>
			Effect.gen(function* () {
				const prefix = `${directory}/silk-build/kcov/43/x64`;
				yield* TestClock.setTime(1000);
				const writer = yield* service.restore(request(both, { prefix }));
				yield* plant(fs, prefix, "built");
				yield* service.save(prefix, Option.getOrThrow(writer.key));
				yield* TestClock.setTime(2000);
				for (const other of [
					request(both, { prefix, tool: toolOf({ build: "make install!" }) }),
					request(both, { prefix, environment: { ImageOS: "ubuntu22" } }),
					request(both, { prefix, environment: {} }),
					request(both, { prefix, tool: toolOf({ version: "43-beta.1" }) }),
					request(both, { prefix, tool: toolOf({ name: "kcov-extra" }) }),
					request(new PlanCache({ read: ["pr.12"] }), { prefix }),
				]) {
					yield* fs.remove(prefix, { recursive: true, force: true });
					assert.strictEqual((yield* service.restore(other)).outcome, "miss", JSON.stringify(other.tool));
					assert.strictEqual(yield* read(fs, prefix), "<absent>");
				}
				// The control: the same request is a hit.
				assert.strictEqual((yield* service.restore(request(both, { prefix }))).outcome, "hit");
			}),
		),
	);
});
