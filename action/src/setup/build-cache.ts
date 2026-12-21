/**
 * The cache of a built tool: the tree a `build` tool made, restored before it is built and saved once it was built.
 *
 * @remarks
 * Read the header of `dependency-cache.ts` first: this follows its reasoning, its problems and its deadlines, and reuses
 * its {@link CacheProblem} and its two deadlines rather than writing a second set.
 *
 * - **What an entry is.** The tool's prefix directory (`<RUNNER_TOOL_CACHE>/silk-build-<name>/<version>/<arch>`, the
 *   kit's tool-cache entry), the kit's integrity record inside it included: `build-tool.ts` removes a restored record
 *   before the tree's check, and the kit writes its own after the check passed, so a restored record never marks a tree
 *   complete. The directory is handed to the kit through `ActionCache.literalPath`, because the kit reads every path as a
 *   glob; both calls escape it, because the entry's version is a digest of the path list and the two must agree. That
 *   version holds the whole prefix, so a runner whose tool cache is somewhere else never finds the entry: a tree is
 *   built against the path it lives at.
 * - **What an entry is for.** Its identity: the namespace it is kept under, the machine (operating system, architecture
 *   and the runner image, `ImageOS`, or the word `none` when the image does not say), the tool's name and version and a
 *   digest of what builds it. A tool built on one image can link that image's libraries, so another image never meets
 *   it. The digest is `CacheKey.digest` (16 characters) of one canonical JSON of the tool's `build`, `check`, `path` and
 *   `env`, the `env` keys sorted: a `build` that differs by one character is another identity and never finds the old
 *   tree, and two spellings of the same `env` in another order are one. `timeoutSeconds` is not in it (a longer
 *   deadline builds the same tree).
 * - **The key** is `<namespace>-build-<platform>-<arch>-<image>-<name>@<version>-<digest>-<generation>`. The first seven
 *   segments are the {@link BuildIdentity} and are the one restore key per namespace, each ending in the separator. A
 *   restore key is a prefix match, so no segment may be a prefix of another's: every segment that can hold a `-` (the
 *   namespace, the image, and the name and version together) goes through the kit's `CacheKey.encodeSegment`, so the rung
 *   for `tool@1.92.0` cannot match the entry of `tool@1.92.0-beta.1`, which is `tool@1.92.0%2Dbeta.1`. The literal
 *   `build`, the platform and the architecture (closed sets of letters and digits), the digest and the generation (hex)
 *   cannot hold one.
 * - **The generation is a property of this backend**: the Actions cache cannot overwrite an entry, and a tree
 *   that was rebuilt (because a restored one no longer worked) needs a newer entry to go into. It is the time the key of
 *   this run was made, in milliseconds through `Clock`, as lower-case hex, read once when {@link BuildCache}'s `restore`
 *   makes the key, so a rebuild is saved under a key newer than the entry it replaced. **"Newest" is the service's word**:
 *   a restore finds the most recently created entry that prefix-matches a rung, and GitHub documents that the job reads
 *   its own ref's scope first and then the default branch's, looking through every key of a scope before the next, so
 *   "newest" and the namespace order hold within each scope. The real-runner jobs `tools-save` and `tools-restore` ran a save, a restore on a fresh runner and a rebuilt tree saved under a newer generation against the hosted service; they did not show the newest of two entries winning or the namespace order. A clock that runs backwards between two runners can
 *   save under a generation that sorts older, which changes nothing: the service orders by when an entry was created,
 *   and the generation exists to make the key new.
 *
 * **Save without restoring.** A plan's `cache.restore: false` answers `off` once the key is made: the backend is
 * asked for nothing, not even a lookup, and the tree built in this run is saved under that key.
 *
 * **Which namespace answers.** The rungs are the write namespace's identity first, then each read namespace's in the
 * plan's order (a namespace named twice once), so within one cache scope a restore finds the newest tree of the identity
 * under the first namespace that has one. With no `write` the first read namespace stands in for the primary key, and no key to save under
 * is answered. A namespace is a name that plans which cooperate share, not a boundary: a plan's commands are trusted and
 * can reach the cache service with the job's own credentials.
 *
 * **Failure posture: degrade-to-warning.** Neither member fails. A backend that cannot be reached or a save that is
 * refused comes back as a {@link CacheProblem} for the caller to log, and a restore that went wrong reads as a `miss`: the
 * caller removes whatever it may have left and builds. A restore that fails `misconfigured` (no service is reachable
 * from this job) answers no key, so nothing is saved and the run has the one warning; any other problem still answers it.
 * Each call is given {@link RESTORE_DEADLINE} or
 * {@link SAVE_DEADLINE} as the kit's `timeout` (ten minutes, this action's own figure, the dependency cache's): past it
 * the call fails `timedOut`, which is one problem like any other. A problem is a closed set (an operation and a reason,
 * and the HTTP status when the backend gave one): nothing the backend said is carried.
 *
 * Imports only from `src/setup/` and `src/contract/`.
 *
 * @module setup/build-cache
 */

import type { ActionCacheError } from "@effected/github-actions";
import { ActionCache, CacheKey } from "@effected/github-actions";
import { Clock, Context, Effect, Layer, Option, Result } from "effect";
import type { PlanCache, SetupBuild } from "../contract/setup.js";
import type { CacheProblem } from "./dependency-cache.js";
import { RESTORE_DEADLINE, SAVE_DEADLINE } from "./dependency-cache.js";
import type { Host } from "./host.js";

/** What a tree's entry IS: the namespace it is kept under, the machine, the tool and what builds it. No generation. */
export interface BuildIdentity {
	readonly namespace: string;
	readonly platform: Host["platform"];
	readonly arch: Host["arch"];
	/** The runner image (`ImageOS`), or {@link NO_IMAGE} when it says none. */
	readonly image: string;
	readonly name: string;
	readonly version: string;
	/** {@link buildDigest} of the tool's commands. */
	readonly digest: string;
}

/** The image of a runner that names none: `ImageOS` unset or empty. */
export const NO_IMAGE = "none";

/** The segments that are the identity: the number a restore key keeps. */
const IDENTITY_SEGMENTS = 7;

/** How many characters of the digest the key keeps. */
const DIGEST_LENGTH = 16;

/** The runner image the environment names: `ImageOS` when it is set and not empty, else {@link NO_IMAGE}. */
export const imageOf = (environment: Readonly<Record<string, string>>): string => {
	const image = environment.ImageOS;
	return image === undefined || image === "" ? NO_IMAGE : image;
};

/**
 * The digest of what builds a tool: `CacheKey.digest` of one JSON of its `build`, `check`, `path` and `env`, with the
 * `env` keys in code-unit order. A path list keeps the plan's order (it is the order on `PATH`); an absent `path` or
 * `env` is the empty one, so leaving it out and writing it empty are one tool.
 */
export const buildDigest = (tool: Pick<SetupBuild, "build" | "check" | "path" | "env">): string =>
	// The kit digests an object as its stable JSON text (`StableJson.encode`: keys sorted at every depth, array order
	// kept), so the `env` names need no sorting here and the text is the one this module used to write by hand.
	CacheKey.digest(
		{
			build: tool.build,
			check: tool.check,
			env: Object.fromEntries(
				Object.entries(tool.env ?? {}).map(([name, value]) => [
					name,
					"path" in value ? { path: value.path } : { value: value.value },
				]),
			),
			path: tool.path ?? [],
		},
		DIGEST_LENGTH,
	);

/** The generation of a key made at this time: the milliseconds as lower-case hex. */
export const generationOf = (milliseconds: number): string => Math.max(0, Math.trunc(milliseconds)).toString(16);

/** The segments of a key, in order, as the kit joins them with a `-`. */
const segmentsOf = (identity: BuildIdentity, generation: string): readonly [string, ...string[]] => [
	CacheKey.encodeSegment(identity.namespace),
	"build",
	identity.platform,
	identity.arch,
	CacheKey.encodeSegment(identity.image),
	CacheKey.encodeSegment(`${identity.name}@${identity.version}`),
	identity.digest,
	generation,
];

const keyOf = (identity: BuildIdentity, generation: string): CacheKey =>
	CacheKey.of(...segmentsOf(identity, generation));

/**
 * Whether the key of this identity at this generation is one the cache accepts: the length the kit joins its segments
 * to, at most the kit's `CacheKey.maxLength`. Pure, so a caller asks before {@link buildKey}, which throws for a key
 * past it, so that a key that cannot be made is a cache problem and never a defect.
 */
export const keyFits = (identity: BuildIdentity, generation: string): boolean =>
	segmentsOf(identity, generation).join("-").length <= CacheKey.maxLength;

/** The key a tree of this identity is saved under, at this generation. */
export const buildKey = (identity: BuildIdentity, generation: string): string => keyOf(identity, generation).key;

/**
 * The restore key that finds the newest tree of this identity, at any generation: the identity and the separator after
 * it, a prefix match on the backend that cannot be a prefix of another identity's keys (see the module doc).
 */
export const buildRung = (identity: BuildIdentity): string =>
	// The kit's one rung at that depth. A depth out of range throws, and so dies: it is a wiring mistake.
	keyOf(identity, "0").rung(IDENTITY_SEGMENTS);

/** What the cache is asked to restore a tool's tree into. */
export interface BuildRequest {
	/** The plan's namespaces. */
	readonly cache: PlanCache;
	/** The tool: its name, version and what builds it are in the identity. */
	readonly tool: Pick<SetupBuild, "name" | "version" | "build" | "check" | "path" | "env">;
	/** The runner's machine. */
	readonly host: Host;
	/** The action's whole environment, which names the runner image. */
	readonly environment: Readonly<Record<string, string>>;
	/** The tool's prefix directory: the one path an entry holds. */
	readonly prefix: string;
}

/** How the cache served a tool: it restored an entry, it was asked and had none (or failed), or nothing was asked to be restored. */
export type BuildCacheOutcome = "hit" | "miss" | "off";

/** What a restore answered. */
export interface BuildRestored {
	readonly outcome: BuildCacheOutcome;
	/** The key a tree built in this run is saved under: present only when the plan has a `write` namespace. */
	readonly key: Option.Option<string>;
	/** What went wrong, when something did: the outcome is then a `miss`. */
	readonly problem: Option.Option<CacheProblem>;
}

/** The shape of the {@link BuildCache} service. Neither member fails. */
interface BuildCacheShape {
	/** Restores the newest tree of the tool's identity the plan's namespaces hold, and makes the key a rebuilt tree goes under. */
	readonly restore: (request: BuildRequest) => Effect.Effect<BuildRestored>;
	/** Saves the prefix under a key `restore` made: what the kit says, or the problem. */
	readonly save: (prefix: string, key: string) => Effect.Effect<"written" | "exists" | CacheProblem>;
}

/** A backend problem as the closed set: the reason, and the status when the backend gave one. */
const problemOf = (operation: CacheProblem["operation"], error: ActionCacheError): CacheProblem => ({
	operation,
	reason: error.reason,
	...(error.status === undefined ? {} : { status: error.status }),
});

/**
 * The cache of a built tool: restore a tree before it is built, save it once it was.
 *
 * @remarks
 * See the module doc for the key and the failure posture.
 */
export class BuildCache extends Context.Service<BuildCache, BuildCacheShape>()("silk-action/BuildCache") {
	/**
	 * The cache over the Actions cache.
	 *
	 * @remarks
	 * `restore` reads the clock once for the generation, asks the backend for the key of the write namespace's identity
	 * at that generation (the first read namespace's with no `write`) and, as restore keys, each namespace's identity. Any
	 * hit is `hit`, whichever key matched (the generation is fresh, so none is the primary key's own); no hit is `miss`; a
	 * failure is `miss` with the problem. A plan with `restore: false` is
	 * `off` with its key, and one with no namespace at all is `off` with none (setup does not ask for it).
	 */
	static readonly layerActions: Layer.Layer<BuildCache, never, ActionCache> = Layer.effect(
		BuildCache,
		Effect.gen(function* () {
			const cache = yield* ActionCache;
			return {
				restore: (request) =>
					Effect.gen(function* () {
						const { write, read } = request.cache;
						const namespaces = write === undefined ? read : [write, ...read.filter((namespace) => namespace !== write)];
						const [primaryNamespace] = namespaces;
						if (primaryNamespace === undefined) return { outcome: "off", key: Option.none(), problem: Option.none() };
						// Read once: the key a tree built in this run is saved under is this one, made now.
						const generation = generationOf(yield* Clock.currentTimeMillis);
						const digest = buildDigest(request.tool);
						const image = imageOf(request.environment);
						const identityOf = (namespace: string): BuildIdentity => ({
							namespace,
							platform: request.host.platform,
							arch: request.host.arch,
							image,
							name: request.tool.name,
							version: request.tool.version,
							digest,
						});
						// A key the cache would refuse cannot be made: that is a problem and a miss, never a defect. The primary key
						// is the longest of its rung's family, and a read namespace's rung (made at generation `0`) is checked too.
						if (
							!namespaces.every((namespace) =>
								keyFits(identityOf(namespace), namespace === primaryNamespace ? generation : "0"),
							)
						) {
							return {
								outcome: "miss",
								key: Option.none<string>(),
								problem: Option.some({ operation: "key", reason: "keyTooLong" }),
							};
						}
						const primary = buildKey(identityOf(primaryNamespace), generation);
						const key = write === undefined ? Option.none<string>() : Option.some(primary);
						// Save only: the backend is asked for nothing, and the tree is built and saved under this key.
						if (request.cache.restore === false) return { outcome: "off", key, problem: Option.none() };
						const answer = yield* Effect.result(
							cache.restore([ActionCache.literalPath(request.prefix)], primary, {
								restoreKeys: namespaces.map((namespace) => buildRung(identityOf(namespace))),
								timeout: RESTORE_DEADLINE,
							}),
						);
						if (Result.isFailure(answer)) {
							// No service is reachable from this job (`misconfigured`): a save cannot succeed either, so no key is
							// answered and the one warning is the restore's. Any other problem may be passing, so the tree is still saved.
							return {
								outcome: "miss",
								key: answer.failure.reason === "misconfigured" ? Option.none<string>() : key,
								problem: Option.some(problemOf("restore", answer.failure)),
							};
						}
						return {
							outcome: Option.isSome(answer.success) ? "hit" : "miss",
							key,
							problem: Option.none(),
						};
					}),
				save: (prefix, key) =>
					cache
						.save([ActionCache.literalPath(prefix)], key, { timeout: SAVE_DEADLINE })
						.pipe(Effect.catch((error) => Effect.succeed(problemOf("save", error)))),
			};
		}),
	);

	/** A test double. A member nobody stubbed dies instead of answering. */
	static readonly makeTest = (overrides: Partial<BuildCacheShape> = {}): BuildCacheShape => ({
		restore: () => Effect.die(new Error("BuildCache.makeTest: restore is not stubbed")),
		save: () => Effect.die(new Error("BuildCache.makeTest: save is not stubbed")),
		...overrides,
	});

	/** {@link BuildCache.makeTest} behind `Layer.succeed`. */
	static readonly layerTest = (overrides: Partial<BuildCacheShape> = {}): Layer.Layer<BuildCache> =>
		Layer.succeed(BuildCache, BuildCache.makeTest(overrides));
}
