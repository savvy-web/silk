import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { EventEnvelope } from "../../../src/contract/event.js";
import { ActionIdentity, PackagesIdentity, PlanIdentity } from "../../../src/contract/identity.js";
import {
	MAX_PACKAGES,
	PACKAGES_FILE,
	PackageFile,
	PackageTarget,
	PackagesDocument,
} from "../../../src/contract/packages.js";
import type { IssuePath } from "../../../src/contract/plan.js";
import { Plan, decodePlan, issuePaths } from "../../../src/contract/plan.js";
import { RunResult } from "../../../src/contract/result.js";

/** The contract for packing and publishing a release. */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

const SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
const COREPACK = `sha512.${"a".repeat(128)}`;

const file: Json = { file: "okfit-cli-0.26.0.tgz", sha256: DIGEST, size: 1024 };

const target: Json = {
	name: "@okfit/cli",
	registry: "https://registry.npmjs.org/",
	access: "public",
	provenance: true,
	file: "okfit-cli-0.26.0.tgz",
	sha256: DIGEST,
	integrity: INTEGRITY,
};

const released = (name: string, fields: Json = {}): Json => ({
	name,
	version: "0.26.0",
	dependsOn: [],
	requires: [],
	targets: [{ ...target, name }],
	...fields,
});

const document: Json = {
	$schema: PackagesIdentity.$id,
	commit: SHA,
	packages: [
		{ ...released("@okfit/core"), files: [file] },
		{
			...released("@okfit/cli", {
				dependsOn: ["@okfit/core"],
				requires: [{ name: "okfit-config", version: "1.0.0" }],
			}),
			files: [file],
		},
	],
};

const sourcePlan: Json = {
	$schema: PlanIdentity.$id,
	id: "build",
	checkout: { ref: "refs/heads/main", sha: SHA },
	setup: { runtimes: [{ name: "node", version: "26.14.0" }] },
	artifacts: [
		{
			name: "release",
			retentionDays: 7,
			source: {
				kind: "packages",
				npm: { version: "11.6.2", integrity: COREPACK },
				packages: [
					{ name: "@okfit/cli", version: "0.26.0", path: "packages/cli" },
					{ name: "okfit", version: "0.26.0", path: "." },
				],
			},
		},
	],
	operations: [{ kind: "run", id: "build", name: "Build", command: "pnpm ci:build" }],
};

const publishPlan: Json = {
	$schema: PlanIdentity.$id,
	id: "publish",
	setup: {
		runtimes: [{ name: "node", version: "26.14.0" }],
		packageManager: { name: "npm", version: "11.6.2", integrity: COREPACK },
	},
	publish: {
		artifactId: 42,
		maxBytes: 100_000_000,
		packages: [released("@okfit/core"), released("@okfit/cli", { dependsOn: ["@okfit/core"] })],
	},
	operations: [],
};

const key = (name: string) => ({ _tag: "Key", name }) as const;
const index = (at: number) => ({ _tag: "Index", index: at }) as const;
const other = (name: string) => ({ _tag: "Other", name }) as const;

/** `plan` with its packages source changed. */
const withSource = (fields: Json): Json => ({
	...sourcePlan,
	artifacts: [{ ...sourcePlan.artifacts[0], source: { ...sourcePlan.artifacts[0].source, ...fields } }],
});

const sourcePackage = (fields: Json): Json =>
	withSource({ packages: [{ name: "@okfit/cli", version: "0.26.0", path: "packages/cli", ...fields }] });

const withPublish = (fields: Json): Json => ({ ...publishPlan, publish: { ...publishPlan.publish, ...fields } });

const published = (fields: Json): Json => withPublish({ packages: [released("@okfit/cli", fields)] });

const publishTarget = (fields: Json): Json => published({ targets: [{ ...target, ...fields }] });

const refusedAt = (plan: Json) =>
	Effect.map(Effect.flip(decodePlan(plan)), (error) => {
		assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
		return issuePaths(error);
	});

const source = [key("artifacts"), index(0), key("source")];
const entry = [key("publish"), key("packages"), index(0)];

const refusals: ReadonlyArray<readonly [string, Json, IssuePath]> = [
	["publish beside checkout", { ...publishPlan, checkout: { ref: "refs/heads/main", sha: SHA } }, [key("checkout")]],
	["publish beside cache", { ...publishPlan, cache: { read: ["deps"] } }, [key("cache")]],
	["publish beside artifacts", { ...publishPlan, artifacts: sourcePlan.artifacts }, [key("artifacts")]],
	["publish beside failFast", { ...publishPlan, failFast: false }, [key("failFast")]],
	["publish beside an operation", { ...publishPlan, operations: sourcePlan.operations }, [key("operations")]],
	[
		"publish with no setup",
		{ $schema: PlanIdentity.$id, id: "p", publish: publishPlan.publish, operations: [] },
		[key("setup")],
	],
	[
		"publish with a second runtime",
		{
			...publishPlan,
			setup: {
				...publishPlan.setup,
				runtimes: [...publishPlan.setup.runtimes, { name: "bun", version: "1.3.0" }],
			},
		},
		[key("setup"), key("runtimes")],
	],
	[
		"publish with a package manager that is not npm",
		{
			...publishPlan,
			setup: { ...publishPlan.setup, packageManager: { name: "pnpm", version: "12.29.0", integrity: COREPACK } },
		},
		[key("setup"), key("packageManager")],
	],
	[
		"publish with an npm with no integrity",
		{ ...publishPlan, setup: { ...publishPlan.setup, packageManager: { name: "npm", version: "11.6.2" } } },
		[key("setup"), key("packageManager")],
	],
	[
		"publish with no package manager",
		{ ...publishPlan, setup: { runtimes: publishPlan.setup.runtimes } },
		[key("setup"), key("packageManager")],
	],
	[
		"publish with an install",
		{
			...publishPlan,
			setup: { ...publishPlan.setup, install: { mode: "frozen", ignoreScripts: true } },
		},
		[key("setup"), key("install")],
	],
	[
		"publish with a tool",
		{ ...publishPlan, setup: { ...publishPlan.setup, tools: [{ kind: "biome", version: "2.6.9" }] } },
		[key("setup"), key("tools")],
	],
	[
		"publish with a duplicate name",
		withPublish({ packages: [released("@okfit/core"), released("@okfit/core")] }),
		[key("publish"), key("packages"), index(1), key("name")],
	],
	[
		"publish with a dependsOn that comes later",
		withPublish({ packages: [released("@okfit/cli", { dependsOn: ["@okfit/core"] }), released("@okfit/core")] }),
		[...entry, key("dependsOn"), index(0)],
	],
	[
		"publish with a dependsOn on itself",
		published({ dependsOn: ["@okfit/cli"] }),
		[...entry, key("dependsOn"), index(0)],
	],
	[
		"publish requiring a package of the release",
		published({ requires: [{ name: "@okfit/cli", version: "0.26.0" }] }),
		[...entry, key("requires"), index(0), key("name")],
	],
	["publish with no package", withPublish({ packages: [] }), [key("publish"), key("packages")]],
	["publish with a package with no target", published({ targets: [] }), [...entry, key("targets")]],
	["publish with a pre-release", published({ version: "1.0.0-rc.1" }), [...entry, key("version")]],
	["publish over 100 MB", withPublish({ maxBytes: 100_000_001 }), [key("publish"), key("maxBytes")]],
	["publish carrying a command", published({ command: "x" }), [...entry, key("command")]],
	[
		"a registry over http",
		publishTarget({ registry: "http://registry.example.com/" }),
		[...entry, key("targets"), index(0), key("registry")],
	],
	["a file that is a path", publishTarget({ file: "a/b.tgz" }), [...entry, key("targets"), index(0), key("file")]],
	[
		"an upper-case sha256",
		publishTarget({ sha256: "B".repeat(64) }),
		[...entry, key("targets"), index(0), key("sha256")],
	],
	[
		"an integrity in corepack's form",
		publishTarget({ integrity: COREPACK }),
		[...entry, key("targets"), index(0), key("integrity")],
	],
	["a packages source with no checkout", { ...sourcePlan, checkout: undefined }, [key("artifacts")]],
	["a packages source with no node runtime", { ...sourcePlan, setup: undefined }, [key("artifacts")]],
	[
		"a packages source with a duplicate name",
		withSource({ packages: [sourcePlan.artifacts[0].source.packages[0], sourcePlan.artifacts[0].source.packages[0]] }),
		[...source, key("packages"), index(1), key("name")],
	],
	[
		"a packages source with a pre-release",
		sourcePackage({ version: "1.0.0-rc.1" }),
		[...source, key("packages"), index(0), key("version")],
	],
	[
		"a packages source with a climbing path",
		sourcePackage({ path: "packages/../.." }),
		[...source, key("packages"), index(0), key("path")],
	],
	[
		"a packages source with an absolute path",
		sourcePackage({ path: "/packages" }),
		[...source, key("packages"), index(0), key("path")],
	],
	["a packages source with no package", withSource({ packages: [] }), [...source, key("packages")]],
	["a packages source with dryRun false", withSource({ dryRun: false }), [...source, key("dryRun")]],
	[
		"a second packages source",
		{ ...sourcePlan, artifacts: [sourcePlan.artifacts[0], { ...sourcePlan.artifacts[0], name: "again" }] },
		[key("artifacts"), index(1), key("source")],
	],
	[
		"an artifact named as the index of a packages artifact",
		{
			...sourcePlan,
			artifacts: [{ name: "release-index", retentionDays: 1, source: { kind: "changes" } }, sourcePlan.artifacts[0]],
		},
		[key("artifacts"), index(0), key("name")],
	],
	[
		"an npm below the floor",
		withSource({ npm: { version: "10.9.0", integrity: COREPACK } }),
		[...source, key("npm"), key("version")],
	],
	[
		"an npm integrity in the registry's form",
		withSource({ npm: { version: "11.6.2", integrity: INTEGRITY } }),
		[...source, key("npm"), key("integrity")],
	],
	[
		"a packages npm with no integrity",
		withSource({ npm: { version: "11.6.2" } }),
		[...source, key("npm"), key("integrity")],
	],
	[
		"publish with two targets on one registry",
		published({ targets: [target, { ...target, name: "okfit-cli" }] }),
		[...entry, key("targets"), index(1), key("registry")],
	],
	[
		"publish with one registry spelled two ways",
		published({ targets: [target, { ...target, registry: "https://registry.NPMJS.org" }] }),
		[...entry, key("targets"), index(1), key("registry")],
	],
	[
		"publish with eleven targets",
		published({
			targets: Array.from({ length: 11 }, (_, at) => ({ ...target, registry: `https://r${at}.example.com/` })),
		}),
		[...entry, key("targets")],
	],
	[
		"a packages source under a name of 59 characters",
		{ ...sourcePlan, artifacts: [{ ...sourcePlan.artifacts[0], name: "r".repeat(59) }] },
		[key("artifacts"), index(0), key("name")],
	],
];

describe("a plan that packs or publishes", () => {
	it.effect("decodes a packages source, the root package among them", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(sourcePlan);
			const [artifact] = plan.artifacts ?? [];
			assert.strictEqual(artifact?.source.kind, "packages");
			assert.deepStrictEqual(JSON.parse(JSON.stringify(yield* Schema.encodeEffect(Plan)(plan))), sourcePlan);
		}),
	);

	it.effect("decodes a dry run, and a name of 58 characters", () =>
		Effect.gen(function* () {
			yield* decodePlan(withSource({ dryRun: true }));
			yield* decodePlan({ ...sourcePlan, artifacts: [{ ...sourcePlan.artifacts[0], name: "r".repeat(58) }] });
		}),
	);

	it.effect("decodes a changes artifact beside a packages one, and ten registries for a package", () =>
		Effect.gen(function* () {
			yield* decodePlan({
				...sourcePlan,
				artifacts: [sourcePlan.artifacts[0], { name: "changes", retentionDays: 1, source: { kind: "changes" } }],
			});
			yield* decodePlan(
				published({
					targets: Array.from({ length: 10 }, (_, at) => ({ ...target, registry: `https://r${at}.example.com/` })),
				}),
			);
		}),
	);

	it.effect("decodes a publish plan", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(publishPlan);
			assert.deepStrictEqual(
				plan.publish?.packages.map((each) => each.name),
				["@okfit/core", "@okfit/cli"],
			);
		}),
	);

	for (const [label, plan, path] of refusals) {
		it.effect(`refuses ${label}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(JSON.parse(JSON.stringify(plan))), [path]);
			}),
		);
	}

	for (const registry of [
		"https://registry.npmjs.org/",
		"https://npm.savvyweb.systems",
		"https://npm.pkg.github.com:443/a/@scope",
		"http://127.0.0.1:4873/",
		"http://localhost:4873",
	]) {
		it.effect(`accepts the registry ${registry}`, () => Effect.asVoid(decodePlan(publishTarget({ registry }))));
	}

	for (const registry of [
		"http://example.com/",
		"http://localhost.example.com/",
		"http://127.0.0.1@example.com/",
		"https://user:pass@registry.npmjs.org/",
		"https://registry.npmjs.org/?token=x",
		"https://registry.npmjs.org/#x",
		"https://registry.npmjs.org\\@example.com",
		"ftp://registry.npmjs.org/",
		"https://",
		"https://registry.npmjs.org/\n",
	]) {
		it.effect(`refuses the registry ${JSON.stringify(registry)}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(publishTarget({ registry })), [
					[...entry, key("targets"), index(0), key("registry")],
				]);
			}),
		);
	}

	for (const name of ["okfit", "@okfit/cli", "a.b_c-d", "@a/b"]) {
		it.effect(`accepts the name ${name}`, () => Effect.asVoid(decodePlan(published({ name, targets: [target] }))));
	}

	for (const name of ["", "Okfit", ".x", "_x", "@okfit", "@okfit/", "a/b", "a b", "a\n", "a".repeat(215)]) {
		it.effect(`refuses the name ${JSON.stringify(name.slice(0, 20))}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(published({ name })), [[...entry, key("name")]]);
			}),
		);
	}
});

const decodeDocument = Schema.decodeUnknownEffect(PackagesDocument, { onExcessProperty: "error" });

describe("the packages index", () => {
	it("is one bounded file", () => {
		assert.strictEqual(PACKAGES_FILE, "packages.json");
		assert.strictEqual(MAX_PACKAGES, 100);
	});

	it.effect("round-trips", () =>
		Effect.gen(function* () {
			const decoded = yield* decodeDocument(document);
			const encoded = yield* Schema.encodeEffect(PackagesDocument)(decoded);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), document);
		}),
	);

	it.effect("takes a file and a target on their own", () =>
		Effect.gen(function* () {
			yield* Schema.decodeUnknownEffect(PackageFile)(file);
			yield* Schema.decodeUnknownEffect(PackageTarget)(target);
		}),
	);

	const [core, cli] = document.packages;
	const packages = key("packages");
	const first = [packages, index(0)];
	const refused: ReadonlyArray<readonly [string, Json, IssuePath]> = [
		["no package", { ...document, packages: [] }, [packages]],
		[
			"too many packages",
			{ ...document, packages: Array.from({ length: 101 }, (_, at) => ({ ...core, name: `p${at}` })) },
			[packages],
		],
		["a name twice", { ...document, packages: [core, core] }, [packages, index(1), key("name")]],
		["a dependsOn that is not in it", { ...document, packages: [cli] }, [...first, key("dependsOn"), index(0)]],
		[
			"a requires that is in it",
			{ ...document, packages: [core, { ...cli, requires: [{ name: "@okfit/core", version: "1.0.0" }] }] },
			[packages, index(1), key("requires"), index(0), key("name")],
		],
		["a package with no target", { ...document, packages: [{ ...core, targets: [] }] }, [...first, key("targets")]],
		[
			"two targets on one registry",
			{ ...document, packages: [{ ...core, targets: [target, target] }] },
			[...first, key("targets"), index(1), key("registry")],
		],
		["another document's $schema", { ...document, $schema: PlanIdentity.$id }, [key("$schema")]],
		[
			"a negative size",
			{ ...document, packages: [{ ...core, files: [{ ...file, size: -1 }] }] },
			[...first, key("files"), index(0), key("size")],
		],
		[
			"a file name of ..",
			{ ...document, packages: [{ ...core, files: [{ ...file, file: ".." }] }] },
			[...first, key("files"), index(0), key("file")],
		],
		["an unknown key", { ...document, packages: [{ ...core, log: "x" }] }, [...first, other("log")]],
	];

	for (const [label, value, path] of refused) {
		it.effect(`refuses ${label}`, () =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(decodeDocument(value));
				assert.deepStrictEqual(issuePaths(error), [path]);
			}),
		);
	}

	it.effect("lets a package depend on one listed after it", () =>
		Effect.asVoid(decodeDocument({ ...document, packages: [cli, core] })),
	);
});

const result: Json = {
	$schema: ActionIdentity.$id,
	planId: "publish",
	conclusion: "failure",
	phases: [{ name: "publish", conclusion: "failure", durationMs: 1 }],
	operations: [],
	packages: [
		{ name: "@okfit/cli", version: "0.26.0", conclusion: "packed" },
		{ name: "okfit", version: "0.26.0", conclusion: "failed", reason: "not-built" },
	],
	publish: [
		{ name: "@okfit/cli", version: "0.26.0", registry: "https://registry.npmjs.org/", conclusion: "accepted" },
		{
			name: "okfit",
			version: "0.26.0",
			registry: "https://registry.npmjs.org/",
			conclusion: "held-back",
			reason: "dependency-failed",
		},
	],
};

const decodeResult = Schema.decodeUnknownEffect(RunResult, { onExcessProperty: "error" });

const artifact: Json = { name: "release-1", id: 1, digest: DIGEST, size: 1 };

describe("a result of packing or publishing", () => {
	it.effect("round-trips, with the publish phase and both outcome lists", () =>
		Effect.gen(function* () {
			const decoded = yield* decodeResult(result);
			const encoded = yield* Schema.encodeEffect(RunResult)(decoded);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), result);
		}),
	);

	it.effect("takes each reason and conclusion, and no free text", () =>
		Effect.gen(function* () {
			const [packed] = result.packages;
			const [outcome] = result.publish;
			for (const reason of [
				"not-built",
				"version-differs",
				"no-target",
				"not-packed",
				"cycle",
				"already-published",
				"never-published",
				"registry-unreadable",
				"too-large",
			]) {
				yield* decodeResult({ ...result, packages: [{ ...packed, conclusion: "failed", reason }] });
			}
			for (const conclusion of ["published", "accepted", "present", "failed", "held-back"]) {
				yield* decodeResult({ ...result, publish: [{ ...outcome, conclusion }] });
			}
			for (const reason of [
				"digest-differs",
				"file-differs",
				"refused",
				"not-visible",
				"registry-unreadable",
				"dependency-failed",
				"dependency-missing",
			]) {
				yield* decodeResult({ ...result, publish: [{ ...outcome, conclusion: "failed", reason }] });
			}
			yield* Effect.flip(decodeResult({ ...result, packages: [{ ...packed, reason: "npm ERR! 403" }] }));
			yield* Effect.flip(decodeResult({ ...result, publish: [{ ...outcome, reason: "npm ERR! 403" }] }));
			yield* Effect.flip(decodeResult({ ...result, publish: [{ ...outcome, registry: "npm said no" }] }));
			yield* Effect.flip(decodeResult({ ...result, publish: [{ ...outcome, output: "x" }] }));
		}),
	);

	it.effect("holds twice the plan's artifacts, because a packages source uploads two", () =>
		Effect.gen(function* () {
			yield* decodeResult({ ...result, artifacts: Array.from({ length: 20 }, () => artifact) });
			yield* Effect.flip(decodeResult({ ...result, artifacts: Array.from({ length: 21 }, () => artifact) }));
		}),
	);

	it.effect("holds an outcome for each of 100 packages on each of 10 registries, and no more", () =>
		Effect.gen(function* () {
			const [outcome] = result.publish;
			yield* decodeResult({ ...result, publish: Array.from({ length: 1000 }, () => outcome) });
			const error = yield* Effect.flip(
				decodeResult({ ...result, publish: Array.from({ length: 1001 }, () => outcome) }),
			);
			assert.deepStrictEqual(issuePaths(error), [[key("publish")]]);
		}),
	);

	it("says that an outcome's name is the package's own", () => {
		assert.include(
			JSON.stringify(Schema.toJsonSchemaDocument(RunResult)),
			"The package's own name, not the name a target gives it on a registry.",
		);
	});

	it.effect("is posted a package at a time", () =>
		Effect.gen(function* () {
			const wire = {
				$schema: ActionIdentity.$id,
				planId: "publish",
				sequence: 0,
				at: 0,
				event: { type: "package-finished", outcome: result.publish[0] },
			};
			const decoded = yield* Schema.decodeUnknownEffect(EventEnvelope, { onExcessProperty: "error" })(wire);
			const encoded = yield* Schema.encodeEffect(EventEnvelope)(decoded);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), wire);
		}),
	);
});
