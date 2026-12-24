import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { PlanIdentity } from "../../../src/contract/identity.js";
import * as packagesContract from "../../../src/contract/packages.js";
import type { IssuePath } from "../../../src/contract/plan.js";
import * as planContract from "../../../src/contract/plan.js";
import {
	KEY_ELLIPSIS,
	KNOWN_KEYS,
	MAX_KEY_LENGTH,
	Plan,
	boundKey,
	decodePlan,
	issuePaths,
} from "../../../src/contract/plan.js";
import * as setupContract from "../../../src/contract/setup.js";
import { EXACT_VERSION, INTEGRITY, MAX_TOOLS, NAMESPACE } from "../../../src/contract/setup.js";

/**
 * The plan contract, spec section 7.1: every rule has a refusal below that
 * fails without it. The decoder is strict, so an unknown key anywhere is one
 * of those refusals.
 */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

const valid: Json = {
	$schema: PlanIdentity.$id,
	id: "pln_01JEXAMPLE",
	checkout: {
		ref: "refs/pull/128/head",
		sha: "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51",
		depth: 1,
	},
	failFast: false,
	operations: [
		{
			kind: "run",
			id: "test-fast",
			name: "Tests (fast tier)",
			command: "pnpm run ci:test",
			timeoutSeconds: 900,
		},
	],
};

/** Overrides fields on the first operation. */
const withOp = (plan: Json, fields: Json): Json => ({
	...plan,
	operations: [{ ...plan.operations[0], ...fields }, ...plan.operations.slice(1)],
});

/** Overrides fields on the checkout. */
const withCheckout = (plan: Json, fields: Json): Json => ({
	...plan,
	checkout: { ...plan.checkout, ...fields },
});

const refusals: ReadonlyArray<readonly [string, (plan: Json) => Json]> = [
	["an unknown top-level key", (p) => ({ ...p, tools: [] })],
	["an unknown key inside an operation", (p) => withOp(p, { output: "tail" })],
	["an unknown key inside checkout", (p) => ({ ...p, checkout: { ...p.checkout, token: "x" } })],
	["a $schema that is not PlanIdentity.$id", (p) => ({ ...p, $schema: "https://example.com/plan.json" })],
	["an empty id", (p) => ({ ...p, id: "" })],
	["a ref that is not fully qualified", (p) => withCheckout(p, { ref: "main" })],
	["a sha of 39 characters", (p) => withCheckout(p, { sha: "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a5" })],
	["an upper-case sha", (p) => withCheckout(p, { sha: "9F2C1E0B6C8D4A7F9E3B5D1C2A4F6E8B0D9C7A51" })],
	["a negative depth", (p) => withCheckout(p, { depth: -1 })],
	["a fractional depth", (p) => withCheckout(p, { depth: 1.5 })],
	["an operation id with an upper-case letter", (p) => withOp(p, { id: "Test" })],
	["an operation id starting with a dash", (p) => withOp(p, { id: "-x" })],
	["two operations with the same id", (p) => ({ ...p, operations: [p.operations[0], p.operations[0]] })],
	["an operation kind other than run", (p) => withOp(p, { kind: "sync" })],
	["an empty command", (p) => withOp(p, { command: "" })],
	["an empty name", (p) => withOp(p, { name: "" })],
	["an absolute cwd", (p) => withOp(p, { cwd: "/etc" })],
	["a cwd that climbs out", (p) => withOp(p, { cwd: "packages/../../x" })],
	["a bare .. cwd", (p) => withOp(p, { cwd: ".." })],
	["a cwd ending in a .. segment", (p) => withOp(p, { cwd: "a/.." })],
	["a cwd starting with a .. segment", (p) => withOp(p, { cwd: "../x" })],
	["a cwd that climbs out behind a newline", (p) => withOp(p, { cwd: "a\nb/../../x" })],
	["a cwd with a newline before a .. segment", (p) => withOp(p, { cwd: "a\n../x" })],
	["a cwd with a newline before a slash and a .. segment", (p) => withOp(p, { cwd: "x\n/../y" })],
	["a zero timeout", (p) => withOp(p, { timeoutSeconds: 0 })],
	["a non-string env value", (p) => withOp(p, { env: { CI: true } })],
];

describe("decodePlan", () => {
	it.effect("decodes the spec's example plan", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(valid);
			assert.strictEqual(plan.operations[0]?.id, "test-fast");
			assert.strictEqual(plan.checkout?.ref, "refs/pull/128/head");
			assert.strictEqual(plan.failFast, false);
		}),
	);

	it.effect("accepts a plan with no checkout and no operations", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan({ $schema: PlanIdentity.$id, id: "p", operations: [] });
			assert.strictEqual(plan.id, "p");
			assert.isUndefined(plan.checkout);
			assert.strictEqual(plan.operations.length, 0);
		}),
	);

	for (const [label, mutate] of refusals) {
		it.effect(`refuses ${label}`, () =>
			Effect.gen(function* () {
				// Flipped, so a defect fails the test instead of passing as a refusal.
				const error = yield* Effect.flip(decodePlan(mutate(valid)));
				assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
			}),
		);
	}

	for (const cwd of ["a..b", "..a", "a/...", ".github", "packages/a", "a/."]) {
		it.effect(`accepts the cwd ${JSON.stringify(cwd)}`, () =>
			Effect.gen(function* () {
				const plan = yield* decodePlan(withOp(valid, { cwd }));
				assert.strictEqual(plan.operations[0]?.cwd, cwd);
			}),
		);
	}

	it.effect("accepts depth 0, a nested relative cwd and a string env", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withOp(withCheckout(valid, { depth: 0 }), { cwd: "packages/a", env: { CI: "true" } }),
			);
			assert.strictEqual(plan.checkout?.depth, 0);
			assert.strictEqual(plan.operations[0]?.cwd, "packages/a");
			assert.deepStrictEqual(plan.operations[0]?.env, { CI: "true" });
		}),
	);
});

/** A setup that names everything: both the runtime and the package manager it needs, and an install. */
const setupFull: Json = {
	runtimes: [{ name: "node", version: "24.11.0" }],
	packageManager: { name: "pnpm", version: "12.10.1", integrity: `sha512.${"a".repeat(128)}` },
	install: { mode: "frozen", ignoreScripts: true },
};

/** The paths a plan refused for `plan` decodes to. */
const refusedAt = (plan: Json) =>
	Effect.map(Effect.flip(decodePlan(plan)), (error) => {
		assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
		return issuePaths(error);
	});

describe("setup and cache", () => {
	const withSetup = (setup: Json): Json => ({ ...valid, setup });
	/** A download entry that decodes, with `fields` laid over it. */
	const download = (fields: Json): Json => ({
		kind: "download",
		name: "tool",
		version: "1.0.0",
		format: "tar",
		url: "https://example.test/tool.tar.gz",
		binary: "tool",
		...fields,
	});
	/** A build entry that decodes, with `fields` laid over it. */
	const build = (fields: Json): Json => ({
		kind: "build",
		name: "kcov",
		version: "43",
		build: "make install",
		check: '"$SILK_TOOL_PREFIX/bin/kcov" --version',
		...fields,
	});
	const withCache = (cache: Json, setup: Json = setupFull): Json => ({ ...valid, setup, cache });
	const key = (name: string) => ({ _tag: "Key", name }) as const;
	const index = (at: number) => ({ _tag: "Index", index: at }) as const;
	const other = (name: string) => ({ _tag: "Other", name }) as const;

	it.effect("decodes a plan labelled 6.0", () =>
		Effect.gen(function* () {
			assert.include(PlanIdentity.$id, "/schemas/6.0/plan.json");
			const plan = yield* decodePlan({ ...valid, setup: setupFull, $schema: PlanIdentity.$id });
			assert.strictEqual(plan.$schema, PlanIdentity.$id);
		}),
	);

	for (const label of ["6.1", "6.2", "7.0"]) {
		it.effect(`refuses a plan labelled ${label}`, () =>
			Effect.gen(function* () {
				const $schema = PlanIdentity.$id.replace(/\/schemas\/[^/]+\//, `/schemas/${label}/`);
				assert.include($schema, `/schemas/${label}/plan.json`);
				assert.deepStrictEqual(yield* refusedAt({ ...valid, setup: setupFull, $schema }), [[key("$schema")]]);
			}),
		);
	}

	const turbo = { api: "https://cache.savvyweb.systems", token: "secret-token" };

	for (const cache of [
		{ read: ["deps"], turbo },
		{ write: "deps", read: [], restore: false },
		{ write: "deps", read: [], restore: false, turbo },
		{ write: "deps", read: ["deps"], restore: true },
		{ read: [], turbo: { ...turbo, token: "!".repeat(4096) } },
	]) {
		it.effect(`accepts the cache ${JSON.stringify(cache).slice(0, 120)}`, () =>
			Effect.gen(function* () {
				const plan = yield* decodePlan(withCache(cache));
				assert.strictEqual(plan.cache?.restore, cache.restore);
				assert.strictEqual(plan.cache?.turbo?.api, cache.turbo?.api);
				assert.strictEqual(plan.cache?.turbo?.token, cache.turbo?.token);
			}),
		);
	}

	const atCache = [key("cache")];
	const atApi = [...atCache, key("turbo"), key("api")];
	const atToken = [...atCache, key("turbo"), key("token")];
	for (const [label, cache, path] of [
		["a cache that does nothing", { read: [] }, atCache],
		["a Turbo-only cache told not to restore, with nothing to save", { read: [], restore: false, turbo }, atCache],
		["a cache with nothing to save and told not to restore", { read: ["deps"], restore: false }, atCache],
		[
			"a cache that names a namespace to read and is told not to",
			{ write: "deps", read: ["deps"], restore: false },
			atCache,
		],
		["an http turbo api", { read: [], turbo: { ...turbo, api: "http://cache.savvyweb.systems" } }, atApi],
		[
			"a turbo api with a user",
			{ read: [], turbo: { ...turbo, api: "https://user:pw@cache.savvyweb.systems" } },
			atApi,
		],
		[
			"a turbo api that is too long",
			{ read: [], turbo: { ...turbo, api: `https://a.test/${"a".repeat(2048)}` } },
			atApi,
		],
		["an empty turbo token", { read: [], turbo: { ...turbo, token: "" } }, atToken],
		["a turbo token with a line break", { read: [], turbo: { ...turbo, token: "a\nb" } }, atToken],
		["a turbo token with a space", { read: [], turbo: { ...turbo, token: "a b" } }, atToken],
		["a turbo token of 4097 characters", { read: [], turbo: { ...turbo, token: "a".repeat(4097) } }, atToken],
		[
			"an unknown key in turbo",
			{ read: [], turbo: { ...turbo, extra: 1 } },
			[...atCache, key("turbo"), other("extra")],
		],
		["a turbo with no api", { read: [], turbo: { token: "t" } }, atApi],
	] as const) {
		it.effect(`refuses ${label}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(withCache(cache)), [path]);
			}),
		);
	}

	it.effect("decodes a cache that is Turbo access alone, on a plan with no setup", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan({ ...valid, cache: { read: [], turbo } });
			assert.strictEqual(plan.cache?.turbo?.token, turbo.token);
		}),
	);

	it.effect("still refuses a namespace with no setup, at cache", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* refusedAt({ ...valid, cache: { read: ["deps"] } }), [[key("cache")]]);
			assert.deepStrictEqual(yield* refusedAt({ ...valid, cache: { read: ["deps"], turbo } }), [[key("cache")]]);
		}),
	);

	it.effect("decodes a plan with a full setup and a cache", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(withCache({ write: "deps", read: ["deps", "main"] }));
			assert.strictEqual(plan.setup?.runtimes?.[0]?.version, "24.11.0");
			assert.strictEqual(plan.setup?.packageManager?.name, "pnpm");
			assert.strictEqual(plan.setup?.install?.ignoreScripts, true);
			assert.strictEqual(plan.cache?.write, "deps");
			assert.deepStrictEqual([...(plan.cache?.read ?? [])], ["deps", "main"]);
		}),
	);

	it.effect("decodes a cache beside a build tool and no install: the cache is the tool's", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(withCache({ write: "tools", read: ["tools", "main"] }, { tools: [build({})] }));
			assert.isUndefined(plan.setup?.install);
			assert.strictEqual(plan.cache?.write, "tools");
			// A build tool among others is enough, wherever it stands in the list.
			yield* decodePlan(
				withCache(
					{ read: ["main"] },
					{ tools: [{ kind: "biome", version: "2.3.14" }, download({ name: "other" }), build({})] },
				),
			);
		}),
	);

	for (const [what, setup] of [
		["a download", { tools: [download({})] }],
		["a Biome", { tools: [{ kind: "biome", version: "2.3.14" }] }],
		["a BATS", { tools: [{ kind: "bats", version: "1.14.0" }] }],
		["a Biome and a download", { tools: [{ kind: "biome", source: "config" }, download({})] }],
		["a runtime", { runtimes: [{ name: "node", version: "24.11.0" }] }],
	] as const) {
		it.effect(`refuses a cache beside ${what} and no install, at cache, with the rule's own sentence`, () =>
			Effect.gen(function* () {
				const plan = withCache({ write: "deps", read: [] }, setup);
				assert.deepStrictEqual(yield* refusedAt(plan), [[key("cache")]]);
				const error = yield* Effect.flip(decodePlan(plan));
				assert.include(String(error), "cache needs setup.install or a build tool");
			}),
		);
	}

	it.effect("decodes tools as a list, each entry its own class, and refuses the object form", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withSetup({
					tools: [
						{ kind: "bats", version: "1.14.0" },
						{ kind: "biome", source: "config" },
					],
				}),
			);
			assert.deepStrictEqual(
				plan.setup?.tools?.map((tool) => tool.kind),
				["bats", "biome"],
			);
			yield* refusedAt(withSetup({ tools: { biome: { version: "2.3.14" } } }));
		}),
	);

	it.effect("leaves both absent when the plan names neither: left out means not set up", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(valid);
			assert.isUndefined(plan.setup);
			assert.isUndefined(plan.cache);
		}),
	);

	it.effect("decodes a setup of runtimes alone", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(withSetup({ runtimes: [{ name: "deno", version: "2.5.0" }] }));
			assert.isUndefined(plan.setup?.packageManager);
			assert.isUndefined(plan.setup?.install);
		}),
	);

	it.effect("decodes a runtime with a sha256, and keeps it", () =>
		Effect.gen(function* () {
			const digest = "b".repeat(64);
			const plan = yield* decodePlan(withSetup({ runtimes: [{ name: "node", version: "24.11.0", sha256: digest }] }));
			assert.strictEqual(plan.setup?.runtimes?.[0]?.sha256, digest);
		}),
	);

	it.effect("refuses a bad runtime sha256 at setup.runtimes.0.sha256", () =>
		Effect.gen(function* () {
			for (const sha256 of ["g".repeat(64), "b".repeat(63), `sha256:${"b".repeat(64)}`]) {
				assert.deepStrictEqual(
					yield* refusedAt(withSetup({ runtimes: [{ name: "node", version: "24.11.0", sha256 }] })),
					[[key("setup"), key("runtimes"), index(0), key("sha256")]],
				);
			}
		}),
	);

	it("says in the plan document that a runtime's digest is for the archive of the runner the job runs on", () => {
		const defs: Json = (Schema.toJsonSchemaDocument(Plan) as Json).definitions;
		const name = Object.keys(defs).find((key) => key.startsWith("SetupRuntime"));
		assert.isDefined(name);
		const property: Json = defs[name as string].properties.sha256;
		// The description is on the encoded side, beside the kit's pattern (an annotateKey one is lost: effected#1673).
		assert.match(String(property.description), /archive for the runner the job runs on/);
		assert.strictEqual(property.pattern, "^[0-9A-Fa-f]{64}$");
	});

	it("shares the version, integrity and namespace patterns with the plan document", () => {
		const document = JSON.stringify(Schema.toJsonSchemaDocument(Plan));
		// The pattern text as JSON writes it, so a drifted pattern in the document is a failure here.
		for (const pattern of [EXACT_VERSION, INTEGRITY, NAMESPACE]) {
			assert.include(document, JSON.stringify(pattern.source).slice(1, -1));
		}
		assert.include(document, '"setup"');
		assert.include(document, '"cache"');
		assert.notMatch(document, /wall[- ]clock/i);
	});

	const refusalsAt: ReadonlyArray<readonly [string, Json, ReadonlyArray<ReadonlyArray<unknown>>]> = [
		// The rules about setup's own fields report at `setup`.
		["an empty setup", withSetup({}), [[key("setup")]]],
		[
			"an install without a package manager",
			withSetup({ runtimes: setupFull.runtimes, install: setupFull.install }),
			[[key("setup")]],
		],
		[
			"a pnpm package manager without a node runtime",
			withSetup({ ...setupFull, runtimes: [{ name: "bun", version: "1.3.0" }] }),
			[[key("setup")]],
		],
		[
			"an npm package manager with no runtimes",
			withSetup({ packageManager: { name: "npm", version: "11.0.0" } }),
			[[key("setup")]],
		],
		[
			"a bun package manager without the bun runtime",
			withSetup({ ...setupFull, packageManager: { name: "bun", version: "1.3.0" } }),
			[[key("setup")]],
		],
		[
			"a bun package manager at another version than the bun runtime",
			withSetup({
				runtimes: [{ name: "bun", version: "1.3.1" }],
				packageManager: { name: "bun", version: "1.3.0" },
			}),
			[[key("setup")]],
		],
		[
			"a bun package manager with an integrity",
			withSetup({
				runtimes: [{ name: "bun", version: "1.3.0" }],
				packageManager: { name: "bun", version: "1.3.0", integrity: `sha512.${"a".repeat(128)}` },
			}),
			[[key("setup")]],
		],
		[
			"two runtimes of one name",
			withSetup({
				runtimes: [
					{ name: "node", version: "24.11.0" },
					{ name: "node", version: "22.0.0" },
				],
			}),
			[[key("setup"), key("runtimes")]],
		],
		["an empty runtimes list", withSetup({ runtimes: [] }), [[key("setup"), key("runtimes")]]],
		// The rules about the cache report at `cache`.
		[
			"a cache with no install to cache",
			withCache({ write: "deps", read: [] }, { runtimes: setupFull.runtimes }),
			[[key("cache")]],
		],
		["a cache and no setup at all", { ...valid, cache: { write: "deps", read: [] } }, [[key("cache")]]],
		["a cache that can do nothing", withCache({ read: [] }), [[key("cache")]]],
		// Field-level refusals carry their own path, down to the field.
		[
			"a version range in a runtime",
			withSetup({ runtimes: [{ name: "node", version: "^24.11.0" }] }),
			[[key("setup"), key("runtimes"), index(0), key("version")]],
		],
		[
			"auto as the package manager",
			withSetup({ ...setupFull, packageManager: "auto" }),
			[[key("setup"), key("packageManager")]],
		],
		[
			"a wrong integrity",
			withSetup({ ...setupFull, packageManager: { name: "pnpm", version: "12.10.1", integrity: "sha256-x" } }),
			[[key("setup"), key("packageManager"), key("integrity")]],
		],
		[
			"an integrity in the registry's SRI form",
			withSetup({
				...setupFull,
				packageManager: { name: "pnpm", version: "12.10.1", integrity: `sha512-${"A".repeat(86)}==` },
			}),
			[[key("setup"), key("packageManager"), key("integrity")]],
		],
		[
			"an install mode that is not one",
			withSetup({ ...setupFull, install: { mode: "clean", ignoreScripts: true } }),
			[[key("setup"), key("install"), key("mode")]],
		],
		[
			"an install that leaves ignoreScripts out",
			withSetup({ ...setupFull, install: { mode: "frozen" } }),
			[[key("setup"), key("install"), key("ignoreScripts")]],
		],
		// The tool names and `kind` are the contract's own words, so they are shown as fields and not quoted as plan text.
		[
			"a Biome below the floor",
			withSetup({ tools: [{ kind: "biome", version: "1.9.4" }] }),
			// The version member's rule fails at the entry; the config member, tried too, finds a `version` it does not know.
			[
				[key("setup"), key("tools"), index(0)],
				[key("setup"), key("tools"), index(0), key("version")],
			],
		],
		[
			"a Biome with a version that is not exact",
			withSetup({ tools: [{ kind: "biome", version: "latest" }] }),
			[[key("setup"), key("tools"), index(0), key("version")]],
		],
		// A union's members hold `version` and `source`; the contract's own names stay fields, never quoted plan text.
		[
			"a Biome that names a version and a source",
			withSetup({ tools: [{ kind: "biome", version: "2.3.14", source: "config" }] }),
			[
				[key("setup"), key("tools"), index(0), key("source")],
				[key("setup"), key("tools"), index(0), key("version")],
			],
		],
		[
			"a Biome that names neither",
			withSetup({ tools: [{ kind: "biome" }] }),
			[
				[key("setup"), key("tools"), index(0), key("version")],
				[key("setup"), key("tools"), index(0), key("source")],
			],
		],
		[
			"a Biome with a source that is not offered",
			withSetup({ tools: [{ kind: "biome", source: "plan" }] }),
			[[key("setup"), key("tools"), index(0), key("source")]],
		],
		[
			"bats that names no version",
			withSetup({ tools: [{ kind: "bats" }] }),
			[[key("setup"), key("tools"), index(0), key("version")]],
		],
		[
			"bats libraries that name none",
			withSetup({ tools: [{ kind: "bats", version: "1.14.0", libraries: {} }] }),
			[[key("setup"), key("tools"), index(0), key("libraries")]],
		],
		// A library's name has a `-` in it and is the contract's own word, so it is a field and not quoted plan text.
		[
			"a library version that is not exact",
			withSetup({ tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "latest" } }] }),
			[[key("setup"), key("tools"), index(0), key("libraries"), key("bats-support")]],
		],
		[
			"bats-assert without bats-support",
			withSetup({ tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-assert": "2.2.4" } }] }),
			[[key("setup"), key("tools"), index(0), key("libraries")]],
		],
		[
			"a library the plan does not offer",
			withSetup({
				tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "0.3.0", "bats-detik": "1.0.0" } }],
			}),
			[[key("setup"), key("tools"), index(0), key("libraries"), other("bats-detik")]],
		],
		["tools that name nothing", withSetup({ tools: [] }), [[key("setup"), key("tools")]]],
		[
			"the object form of tools",
			withSetup({ tools: { biome: { version: "2.3.14" } } }),
			[[key("setup"), key("tools")]],
		],
		["a tool with no kind", withSetup({ tools: [{ version: "2.3.14" }] }), [[key("setup"), key("tools"), index(0)]]],
		[
			"a kind the plan does not offer",
			withSetup({
				tools: [
					{ kind: "biome", version: "2.3.14" },
					{ kind: "kcov", version: "43.0.0" },
				],
			}),
			[[key("setup"), key("tools"), index(1)]],
		],
		[
			"a tool with an unknown key",
			withSetup({ tools: [{ kind: "biome", version: "2.3.14", kcov: true }] }),
			// The key the plan wrote is named, as plan text (bounded and quoted by each sink); the config member, tried too, adds `version`.
			[
				[key("setup"), key("tools"), index(0), other("kcov")],
				[key("setup"), key("tools"), index(0), key("version")],
			],
		],
		[
			"a Biome named twice",
			withSetup({
				tools: [
					{ kind: "biome", version: "2.3.14" },
					{ kind: "bats", version: "1.14.0" },
					{ kind: "biome", source: "config" },
				],
			}),
			// The entry that repeats, at its `kind`: the third, not the list.
			[[key("setup"), key("tools"), index(2), key("kind")]],
		],
		[
			"bats named twice",
			withSetup({
				tools: [
					{ kind: "bats", version: "1.14.0" },
					{ kind: "bats", version: "1.13.0" },
				],
			}),
			[[key("setup"), key("tools"), index(1), key("kind")]],
		],
		// A download, through the whole plan: the path names the entry's field, so the message points at the part that is wrong.
		[
			"a download with an http address",
			withSetup({ tools: [download({ url: "http://example.test/tool.tar.gz" })] }),
			[[key("setup"), key("tools"), index(0), key("url")]],
		],
		[
			"a download whose address holds a user",
			withSetup({
				tools: [{ kind: "bats", version: "1.14.0" }, download({ url: "https://user:secret@example.test/t.tar.gz" })],
			}),
			[[key("setup"), key("tools"), index(1), key("url")]],
		],
		[
			"a download with a .. segment in the middle of its subdirectory",
			withSetup({ tools: [download({ subdirectory: "pkg/../bin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with a line break in its subdirectory",
			withSetup({ tools: [download({ subdirectory: "pkg\nbin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with an absolute subdirectory",
			withSetup({ tools: [download({ subdirectory: "/usr/bin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with a subdirectory beside the file format",
			withSetup({ tools: [download({ format: "file", subdirectory: "bin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with a binary that is a path",
			withSetup({ tools: [download({ binary: "bin/tool" })] }),
			[[key("setup"), key("tools"), index(0), key("binary")]],
		],
		[
			"a download with a format that is not offered",
			withSetup({ tools: [download({ format: "xz" })] }),
			[[key("setup"), key("tools"), index(0), key("format")]],
		],
		[
			"a download with a sha256 in the wrong form",
			withSetup({ tools: [download({ sha256: "ABC" })] }),
			[[key("setup"), key("tools"), index(0), key("sha256")]],
		],
		[
			"a download with an unknown key",
			withSetup({ tools: [download({ probe: "tool --version" })] }),
			[[key("setup"), key("tools"), index(0), other("probe")]],
		],
		[
			// `check` is a build's field, so the contract spells it and it is shown as a key, but a download has none.
			"a download with a build's check",
			withSetup({ tools: [download({ check: "tool --version" })] }),
			[[key("setup"), key("tools"), index(0), key("check")]],
		],
		[
			"a download named twice",
			withSetup({ tools: [download({}), { kind: "biome", version: "2.3.14" }, download({ version: "2.0.0" })] }),
			// The second entry with the name, at its `name`.
			[[key("setup"), key("tools"), index(2), key("name")]],
		],
		// A build, through the whole plan (Review Focus 1): the path names the field that is wrong.
		[
			"a build whose path climbs out of its directory",
			withSetup({ tools: [build({ path: ["../x"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(0)]],
		],
		[
			"a build whose path is absolute",
			withSetup({ tools: [build({ path: ["bin", "/usr/bin"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(1)]],
		],
		[
			"a build whose path holds a line break in the middle",
			withSetup({ tools: [build({ path: ["a\nb"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(0)]],
		],
		[
			"a build whose path has a .. segment in the middle",
			withSetup({ tools: [build({ path: ["a/../b"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(0)]],
		],
		[
			"a build whose env path climbs out",
			withSetup({ tools: [build({ env: { HOME_OF: { path: "../x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("HOME_OF"), key("path")]],
		],
		[
			"a build whose env path holds a line break in the middle",
			withSetup({ tools: [build({ env: { HOME_OF: { path: "a\nb" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("HOME_OF"), key("path")]],
		],
		[
			"a build whose env names PATH",
			withSetup({ tools: [build({ env: { PATH: { value: "/x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("PATH")]],
		],
		[
			"a build whose env names __proto__ (an own key, parsed from text)",
			withSetup({ tools: [build({ env: JSON.parse('{"__proto__":{"value":"x"}}') })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("__proto__")]],
		],
		[
			"a build whose env names path in lower case",
			withSetup({ tools: [build({ env: { path: { value: "/x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), key("path")]],
		],
		[
			"a build whose env names the prefix variable",
			withSetup({ tools: [build({ env: { SILK_TOOL_PREFIX: { value: "/x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("SILK_TOOL_PREFIX")]],
		],
		[
			"a build whose env has two names that differ only by case",
			withSetup({ tools: [build({ env: { Foo: { value: "1" }, FOO: { value: "2" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("FOO")]],
		],
		[
			"a build with an empty build",
			withSetup({ tools: [build({ build: "" })] }),
			[[key("setup"), key("tools"), index(0), key("build")]],
		],
		[
			"a build with no check",
			withSetup({ tools: [{ kind: "build", name: "a", version: "1", build: "true" }] }),
			[[key("setup"), key("tools"), index(0), key("check")]],
		],
		[
			"a build with a timeout of 0",
			withSetup({ tools: [build({ timeoutSeconds: 0 })] }),
			[[key("setup"), key("tools"), index(0), key("timeoutSeconds")]],
		],
		[
			"a build with an unknown key",
			withSetup({ tools: [build({ output: "tail" })] }),
			[[key("setup"), key("tools"), index(0), other("output")]],
		],
		[
			"a build and a download that share a name",
			withSetup({ tools: [download({ name: "zig" }), build({ name: "zig" })] }),
			[[key("setup"), key("tools"), index(1), key("name")]],
		],
		[
			"a build named twice",
			withSetup({ tools: [build({}), build({ version: "44" })] }),
			[[key("setup"), key("tools"), index(1), key("name")]],
		],
		[
			"more tools than the list may hold",
			withSetup({ tools: Array.from({ length: MAX_TOOLS + 1 }, () => ({ kind: "biome", version: "2.3.14" })) }),
			[[key("setup"), key("tools")]],
		],
		["a write namespace in upper case", withCache({ write: "Main", read: [] }), [[key("cache"), key("write")]]],
		["a namespace read twice", withCache({ read: ["a", "a"] }), [[key("cache"), key("read")]]],
		// An unknown key is data: carried as Other, at the depth it was written.
		["an unknown key in setup", withSetup({ ...setupFull, linters: [] }), [[key("setup"), other("linters")]]],
		[
			"an unknown key in a runtime",
			withSetup({ runtimes: [{ name: "node", version: "24.11.0", arch: "arm64" }] }),
			[[key("setup"), key("runtimes"), index(0), other("arch")]],
		],
		[
			"an unknown key in the package manager",
			withSetup({ ...setupFull, packageManager: { name: "pnpm", version: "12.10.1", mirror: "x" } }),
			[[key("setup"), key("packageManager"), other("mirror")]],
		],
		[
			"an unknown key in install",
			withSetup({ ...setupFull, install: { mode: "frozen", ignoreScripts: true, args: [] } }),
			[[key("setup"), key("install"), other("args")]],
		],
		["an unknown key in cache", withCache({ write: "deps", read: [], ttl: 1 }), [[key("cache"), other("ttl")]]],
	];

	for (const [label, plan, expected] of refusalsAt) {
		it.effect(`refuses ${label}, at the path it names`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(plan), expected);
			}),
		);
	}

	// The path is the entry that repeats and the decoder's message names the kind.
	for (const [kind, tools, position] of [
		[
			"biome",
			[
				{ kind: "biome", version: "2.3.14" },
				{ kind: "bats", version: "1.14.0" },
				{ kind: "biome", source: "config" },
			],
			2,
		],
		[
			"bats",
			[
				{ kind: "bats", version: "1.14.0" },
				{ kind: "bats", version: "1.13.0" },
			],
			1,
		],
	] as const) {
		it.effect(
			`a plan that names ${kind} twice is refused at the kind of the second entry, with the rule's message`,
			() =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(decodePlan(withSetup({ tools })));
					assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
					assert.deepStrictEqual(issuePaths(error), [[key("setup"), key("tools"), index(position), key("kind")]]);
					assert.include(String(error), `tools names ${kind} more than once`);
				}),
		);
	}

	it.effect(
		"a plan that names a download twice is refused at the name of the second entry, with the rule's message",
		() =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(
					decodePlan(withSetup({ tools: [download({}), download({ version: "2.0.0" })] })),
				);
				assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
				assert.deepStrictEqual(issuePaths(error), [[key("setup"), key("tools"), index(1), key("name")]]);
				assert.include(String(error), 'tool "tool" appears more than once');
			}),
	);

	it.effect("a download beside the file format and a subdirectory says what is wrong", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				decodePlan(withSetup({ tools: [download({ format: "file", subdirectory: "bin" })] })),
			);
			assert.include(String(error), "subdirectory needs format tar or zip");
		}),
	);

	it.effect("decodes a plan with a download among the other tools", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withSetup({
					tools: [{ kind: "biome", version: "2.3.14" }, download({ name: "actionlint", binary: "actionlint" })],
				}),
			);
			assert.strictEqual(plan.setup?.tools?.[1]?.kind, "download");
		}),
	);

	it.effect("decodes a plan with a build among the other three kinds, in the order given", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withSetup({
					tools: [
						build({ path: ["bin"], env: { KCOV_PATH: { path: "bin/kcov" } } }),
						{ kind: "biome", version: "2.3.14" },
						download({ name: "actionlint", binary: "actionlint" }),
						{ kind: "bats", version: "1.14.0" },
					],
				}),
			);
			assert.deepStrictEqual(
				plan.setup?.tools?.map((tool) => tool.kind),
				["build", "biome", "download", "bats"],
			);
		}),
	);

	it.effect("names a refused env's rule in the message, whatever the variable is called", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				decodePlan(withSetup({ tools: [build({ env: { SILK_TOOL_PREFIX: { value: "/x" } } })] })),
			);
			assert.include(String(error), "SILK_TOOL_PREFIX");
		}),
	);

	it.effect("names the fields of the new sections as contract keys, not as plan text", () =>
		Effect.gen(function* () {
			// `ignoreScripts`, `integrity`, `mode`, `read` and `write` are Key at any depth, like every other field.
			for (const name of ["setup", "cache", "runtimes", "packageManager", "install", "version", "integrity"]) {
				assert.deepStrictEqual(
					issuePaths(yield* Effect.flip(decodePlan({ ...valid, [name]: 1 })))[0]?.at(-1),
					key(name),
					name,
				);
			}
		}),
	);

	it.effect("refuses auto in runtimes and in packageManager: there is no auto", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* refusedAt(withSetup({ runtimes: "auto" })), [[key("setup"), key("runtimes")]]);
			assert.deepStrictEqual(yield* refusedAt(withSetup({ runtimes: ["auto"] })), [
				[key("setup"), key("runtimes"), index(0)],
			]);
		}),
	);
});

describe("package manager version floors", () => {
	const withManager = (name: string, version: string): Json => ({
		...valid,
		setup: {
			runtimes: [
				{ name: "node", version: "24.11.0" },
				{ name: "bun", version: "1.3.0" },
			],
			packageManager: { name, version },
		},
	});
	const message = (plan: Json) => Effect.map(Effect.flip(decodePlan(plan)), (error) => String(error.message));

	for (const [name, version, accepted] of [
		["pnpm", "11.29.0", false],
		["pnpm", "10.34.9", false],
		["pnpm", "9.15.9", false],
		["pnpm", "12.0.0", true],
		["pnpm", "12.10.1", true],
		["npm", "10.9.9", false],
		["npm", "11.0.0", true],
		["npm", "12.2.3", true],
	] as const) {
		it.effect(`${accepted ? "accepts" : "refuses"} ${name} ${version}`, () =>
			Effect.gen(function* () {
				if (accepted) {
					const plan = yield* decodePlan(withManager(name, version));
					assert.strictEqual(plan.setup?.packageManager?.version, version);
				} else {
					assert.deepStrictEqual(yield* refusedAt(withManager(name, version)), [[{ _tag: "Key", name: "setup" }]]);
				}
			}),
		);
	}

	// A leading zero must not read as the floor's major: `012.0.0` is 12 to `Number`, and the kit's pin parser
	// refuses it, so it would otherwise decode and fail only after the runtimes were downloaded.
	for (const version of ["012.0.0", "12.01.0", "12.0.00", "12.0.0-rc.01", "12.0.0-01", "12.0.0-0.01"]) {
		it.effect(`refuses pnpm ${version} at the version, for a manager and for a runtime`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(withManager("pnpm", version)), [
					[
						{ _tag: "Key", name: "setup" },
						{ _tag: "Key", name: "packageManager" },
						{ _tag: "Key", name: "version" },
					],
				]);
				const runtime = yield* refusedAt({
					...valid,
					setup: { runtimes: [{ name: "node", version }] },
				});
				assert.deepStrictEqual(runtime, [
					[
						{ _tag: "Key", name: "setup" },
						{ _tag: "Key", name: "runtimes" },
						{ _tag: "Index", index: 0 },
						{ _tag: "Key", name: "version" },
					],
				]);
			}),
		);
	}

	it.effect("refuses npm 011.0.0, which would read as the floor", () =>
		Effect.gen(function* () {
			assert.isAbove((yield* refusedAt(withManager("npm", "011.0.0"))).length, 0);
		}),
	);

	it.effect("still accepts 0.0.0, 10.0.0 and the valid pre-releases, for a manager and for a runtime", () =>
		Effect.gen(function* () {
			yield* decodePlan({ ...valid, setup: { runtimes: [{ name: "node", version: "0.0.0" }] } });
			yield* decodePlan({ ...valid, setup: { runtimes: [{ name: "node", version: "10.0.0" }] } });
			for (const version of ["12.0.0-rc.1", "12.0.0-0", "12.0.0-0a", "12.0.0-0.3.7", "12.0.0-beta", "12.0.0-x-y"]) {
				const plan = yield* decodePlan(withManager("pnpm", version));
				assert.strictEqual(plan.setup?.packageManager?.version, version);
				yield* decodePlan({ ...valid, setup: { runtimes: [{ name: "node", version }] } });
			}
		}),
	);

	it.effect("puts no floor on bun, at any version", () =>
		Effect.gen(function* () {
			for (const version of ["0.1.0", "1.3.0"]) {
				yield* decodePlan({
					...valid,
					setup: {
						runtimes: [{ name: "bun", version }],
						packageManager: { name: "bun", version },
					},
				});
			}
		}),
	);

	it.effect("an integrity is refused for bun, which installs nothing, and says why", () =>
		Effect.gen(function* () {
			const integrity = `sha512.${"a".repeat(128)}`;
			const bun = (packageManager: Record<string, string>): Json => ({
				...valid,
				setup: { runtimes: [{ name: "bun", version: "1.3.0" }], packageManager },
			});
			const refused = yield* message(bun({ name: "bun", version: "1.3.0", integrity }));
			assert.include(refused, "a bun package manager takes no integrity");
			// The controls: bun without one, and npm and pnpm with one, decode.
			const plain = yield* decodePlan(bun({ name: "bun", version: "1.3.0" }));
			assert.isUndefined(plain.setup?.packageManager?.integrity);
			for (const [name, version] of [
				["pnpm", "12.10.1"],
				["npm", "11.0.0"],
			] as const) {
				const plan = yield* decodePlan({
					...valid,
					setup: {
						runtimes: [{ name: "node", version: "24.11.0" }],
						packageManager: { name, version, integrity },
					},
				});
				assert.strictEqual(plan.setup?.packageManager?.integrity, integrity);
			}
		}),
	);

	it.effect("a pre-release of the floor's major decodes: the rule is on the major number", () =>
		Effect.gen(function* () {
			yield* decodePlan(withManager("pnpm", "12.0.0-rc.1"));
			yield* decodePlan(withManager("npm", "11.0.0-beta.1"));
		}),
	);

	it.effect("says the manager, the version given and the floor, in its own words", () =>
		Effect.gen(function* () {
			const pnpm = yield* message(withManager("pnpm", "11.29.0"));
			assert.include(pnpm, "pnpm 11.29.0");
			assert.include(pnpm, "pnpm from major version 12");
			const npm = yield* message(withManager("npm", "10.9.9"));
			assert.include(npm, "npm 10.9.9");
			assert.include(npm, "npm from major version 11");
		}),
	);

	it.effect("checks the version before anything else is built: a floor refusal needs no other fault", () =>
		Effect.gen(function* () {
			// Valid in every other respect (node runtime present, install named): only the floor refuses it.
			const plan = {
				...valid,
				setup: {
					runtimes: [{ name: "node", version: "24.11.0" }],
					packageManager: { name: "pnpm", version: "11.29.0" },
					install: { mode: "frozen", ignoreScripts: true },
				},
			};
			assert.deepStrictEqual(yield* refusedAt(plan), [[{ _tag: "Key", name: "setup" }]]);
			yield* decodePlan({ ...plan, setup: { ...plan.setup, packageManager: { name: "pnpm", version: "12.0.0" } } });
		}),
	);
});

describe("issuePaths", () => {
	/** Decodes with every issue collected, so a test can see more than the first. */
	const issuesOf = (plan: Json) =>
		Effect.flip(Schema.decodeUnknownEffect(Plan, { onExcessProperty: "error", errors: "all" })(plan));

	const key = (name: string) => ({ _tag: "Key", name }) as const;
	const index = (at: number) => ({ _tag: "Index", index: at }) as const;
	const other = (name: string) => ({ _tag: "Other", name }) as const;

	/** The paths a plan with this extra top-level key decodes to. */
	const pathsOfExcess = (name: string) =>
		Effect.map(Effect.flip(decodePlan({ ...valid, [name]: 1 })), (error) => issuePaths(error));

	it.effect("names the failing path as structure, never the value", () =>
		Effect.gen(function* () {
			const paths = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { timeoutSeconds: 4.25 }))));
			assert.deepStrictEqual(paths, [[key("operations"), index(0), key("timeoutSeconds")]]);
			assert.notInclude(JSON.stringify(paths), "4.25");
		}),
	);

	it.effect("carries a key the contract does not define as data, as written", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* pathsOfExcess("nme"), [[other("nme")]]);
			const envKey = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { env: { SECRET_NAME: 7 } }))));
			assert.deepStrictEqual(envKey, [[key("operations"), index(0), key("env"), other("SECRET_NAME")]]);
		}),
	);

	it.effect("refuses __proto__ as an operation's env name, from JSON text where it is an own key", () =>
		Effect.gen(function* () {
			// Decoded, the entry was dropped before the command with nothing said (probed through the bundle).
			const env = JSON.parse('{"__proto__":"x","A":"y"}');
			assert.deepStrictEqual(Object.keys(env), ["__proto__", "A"], "control: the name is an own key");
			const error = yield* Effect.flip(decodePlan(withOp(valid, { env })));
			assert.deepStrictEqual(issuePaths(error), [[key("operations"), index(0), key("env"), other("__proto__")]]);
			assert.include(String(error), "env may not name __proto__");
		}),
	);

	it.effect("carries a hostile key verbatim: it is data, and each sink makes it inert", () =>
		Effect.gen(function* () {
			for (const name of [
				"a\n::error::x",
				"::stop-commands::x",
				"%0A::warning::x",
				"`b`",
				"<script>",
				"a|b",
				"@mention",
				"",
			]) {
				assert.deepStrictEqual(yield* pathsOfExcess(name), [[other(name)]], JSON.stringify(name));
			}
		}),
	);

	it.effect("tests a key by name, not by depth: a contract name out of place is a Key", () =>
		Effect.gen(function* () {
			// Documented behaviour: `command` is a field of an operation, `id` of the plan and the operation.
			assert.deepStrictEqual(yield* pathsOfExcess("command"), [[key("command")]]);
			const envId = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { env: { id: 7 } }))));
			assert.deepStrictEqual(envId, [[key("operations"), index(0), key("env"), key("id")]]);
			// A name no contract field spells is Other at every depth.
			assert.deepStrictEqual(yield* pathsOfExcess("Command"), [[other("Command")]]);
		}),
	);

	it.effect("a document that is not an object is the plan itself: the empty path", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(issuePaths(yield* Effect.flip(decodePlan("a string"))), [[]]);
		}),
	);

	it.effect("lists every distinct path, in order, once", () =>
		Effect.gen(function* () {
			const paths = issuePaths(
				yield* issuesOf(withCheckout(withOp({ ...valid, id: "" }, { kind: "x", name: 3 }), { depth: -1 })),
			);
			assert.deepStrictEqual(paths, [
				[key("id")],
				[key("checkout"), key("depth")],
				[key("operations"), index(0), key("kind")],
				[key("operations"), index(0), key("name")],
			]);
			// Two keys that bound to the same text are one location.
			const longer = issuePaths(
				yield* issuesOf({
					...valid,
					[`${"k".repeat(MAX_KEY_LENGTH + 5)}1`]: 1,
					[`${"k".repeat(MAX_KEY_LENGTH + 5)}2`]: 1,
				}),
			);
			assert.deepStrictEqual(longer, [
				[other(`${"k".repeat(MAX_KEY_LENGTH)}${KEY_ELLIPSIS}`)],
			] satisfies ReadonlyArray<IssuePath>);
		}),
	);

	it.effect("bounds an unknown key, so a 10 kB key is one short segment", () =>
		Effect.gen(function* () {
			const paths = yield* pathsOfExcess("x".repeat(10_000));
			assert.deepStrictEqual(paths, [[other(`${"x".repeat(MAX_KEY_LENGTH)}${KEY_ELLIPSIS}`)]]);
			assert.isBelow(JSON.stringify(paths).length, 200);
		}),
	);
});

describe("boundKey", () => {
	it("keeps a key of up to 64 characters and cuts a longer one to 64 then an ellipsis", () => {
		assert.strictEqual(MAX_KEY_LENGTH, 64);
		assert.strictEqual(KEY_ELLIPSIS, "\u2026");
		assert.strictEqual(boundKey(""), "");
		assert.strictEqual(boundKey("a".repeat(63)), "a".repeat(63));
		assert.strictEqual(boundKey("a".repeat(64)), "a".repeat(64));
		assert.strictEqual(boundKey("a".repeat(65)), `${"a".repeat(64)}\u2026`);
	});

	it("counts characters, not UTF-16 units, so a surrogate pair is never cut in two", () => {
		const pair = "\u{1F600}";
		assert.strictEqual(boundKey(pair.repeat(64)), pair.repeat(64));
		assert.strictEqual(boundKey(pair.repeat(65)), `${pair.repeat(64)}\u2026`);
		// The cut falls between whole code points: re-encoding is lossless.
		assert.strictEqual(Array.from(boundKey(pair.repeat(70))).length, 65);
	});
});

describe("the keys the contract defines", () => {
	/** The field names of every class (or struct) a contract module exports, by export name. */
	const fieldsOf = (module: Record<string, unknown>): ReadonlyArray<readonly [string, ReadonlyArray<string>]> =>
		Object.entries(module).flatMap(([name, exported]) => {
			const fields = (exported as { readonly fields?: unknown } | null)?.fields;
			return typeof fields === "object" && fields !== null ? [[name, Object.keys(fields)] as const] : [];
		});

	const classes = [...fieldsOf(planContract), ...fieldsOf(setupContract), ...fieldsOf(packagesContract)];

	it("the walk reaches the classes it must, so it cannot pass by finding none", () => {
		const names = classes.map(([name]) => name);
		for (const expected of [
			"Plan",
			"PlanCheckout",
			"RunOperation",
			"ChangesSource",
			"PlanArtifact",
			"PlanSetup",
			"SetupBiomeVersion",
			"SetupBiomeConfig",
			"SetupBats",
			"SetupBatsLibraries",
			"SetupDownload",
			"SetupBuild",
			"BuildEnvPath",
			"BuildEnvLiteral",
			"PlanCache",
			"PlanTurboCache",
			"PackagesSource",
			"PlanPublish",
			"PackagesDocument",
			"PackageFile",
			"PackageTarget",
		]) {
			assert.include(names, expected);
		}
	});

	// A key missing from the set is shown quoted, as if it were the plan's own text (`setup.tools."biome"`), so a class
	// added to either module without its fields known here fails this.
	for (const [name, keys] of classes) {
		it(`${name}: every field is a known key`, () => {
			for (const key of keys) {
				assert.isTrue(KNOWN_KEYS.has(key), `${name}.${key} is not in KNOWN_KEYS`);
			}
		});
	}
});

describe("githubToken and artifacts", () => {
	const key = (name: string) => ({ _tag: "Key", name }) as const;
	const index = (at: number) => ({ _tag: "Index", index: at }) as const;
	const other = (name: string) => ({ _tag: "Other", name }) as const;
	const artifact = (fields: Json = {}): Json => ({
		name: "changes",
		retentionDays: 1,
		source: { kind: "changes" },
		...fields,
	});
	const withArtifacts = (artifacts: Json): Json => ({ ...valid, artifacts });

	it.effect("decodes an operation that asks for the job's token", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(withOp(valid, { githubToken: true, env: { CI: "true" } }));
			assert.strictEqual(plan.operations[0]?.githubToken, true);
		}),
	);

	for (const githubToken of [false, "true", 1, null]) {
		it.effect(`refuses githubToken ${JSON.stringify(githubToken)}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(withOp(valid, { githubToken })), [
					[key("operations"), index(0), key("githubToken")],
				]);
			}),
		);
	}

	it.effect("refuses GITHUB_TOKEN in the env of an operation that asks for the job's token", () =>
		Effect.gen(function* () {
			const plan = withOp(valid, { githubToken: true, env: { GITHUB_TOKEN: "x" } });
			assert.deepStrictEqual(yield* refusedAt(plan), [
				[key("operations"), index(0), key("env"), other("GITHUB_TOKEN")],
			]);
		}),
	);

	it.effect("leaves GITHUB_TOKEN to the env of an operation that does not ask", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(withOp(valid, { env: { GITHUB_TOKEN: "x" } }));
			assert.strictEqual(plan.operations[0]?.env?.GITHUB_TOKEN, "x");
		}),
	);

	it.effect("decodes artifacts at both ends of every bound", () =>
		Effect.gen(function* () {
			const artifacts = [
				artifact({ name: "a", retentionDays: 1 }),
				artifact({ name: `0-${"a".repeat(62)}`, retentionDays: 90 }),
				...Array.from({ length: 8 }, (_, at) => artifact({ name: `n${at}` })),
			];
			const plan = yield* decodePlan(withArtifacts(artifacts));
			assert.strictEqual(plan.artifacts?.length, 10);
			assert.strictEqual(plan.artifacts?.[0]?.source.kind, "changes");
			assert.strictEqual(plan.artifacts?.[1]?.retentionDays, 90);
		}),
	);

	const atArtifacts = [key("artifacts")];
	const atName = [...atArtifacts, index(0), key("name")];
	const atDays = [...atArtifacts, index(0), key("retentionDays")];
	for (const [label, artifacts, path] of [
		["no artifact in the list", [], atArtifacts],
		["eleven artifacts", Array.from({ length: 11 }, (_, at) => artifact({ name: `n${at}` })), atArtifacts],
		["two artifacts of one name", [artifact(), artifact({ retentionDays: 2 })], atArtifacts],
		["an empty name", [artifact({ name: "" })], atName],
		["a name of 65 characters", [artifact({ name: "a".repeat(65) })], atName],
		["a name starting with a dash", [artifact({ name: "-a" })], atName],
		["a name with an upper-case letter", [artifact({ name: "A" })], atName],
		["a name with a slash", [artifact({ name: "a/b" })], atName],
		["a retention of zero days", [artifact({ retentionDays: 0 })], atDays],
		["a retention of 91 days", [artifact({ retentionDays: 91 })], atDays],
		["a fractional retention", [artifact({ retentionDays: 1.5 })], atDays],
		[
			"another source kind",
			[artifact({ source: { kind: "path" } })],
			// The source is a union by kind, so a kind that is none of them is refused at the source.
			[...atArtifacts, index(0), key("source")],
		],
		["an unknown key in a source", [artifact({ source: { kind: "changes", extra: 1 } })], undefined],
	] as const) {
		it.effect(`refuses ${label}`, () =>
			Effect.gen(function* () {
				const paths = yield* refusedAt(withArtifacts(artifacts));
				if (path !== undefined) assert.deepStrictEqual(paths, [path]);
			}),
		);
	}

	it.effect("refuses a changes artifact in a plan with no checkout", () =>
		Effect.gen(function* () {
			const { checkout: _, ...plan } = withArtifacts([artifact()]);
			assert.deepStrictEqual(yield* refusedAt(plan), [atArtifacts]);
		}),
	);

	it.effect("decodes a plan which names neither", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(valid);
			assert.isUndefined(plan.artifacts);
			assert.isUndefined(plan.operations[0]?.githubToken);
		}),
	);
});
