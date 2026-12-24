/**
 * The plan: an ordered list of operations a bot asks the action to run.
 *
 * @remarks
 * Decoding is strict ({@link decodePlan}): an unknown key anywhere is an
 * error, because a plan carrying a section this build does not know would
 * otherwise run without it, which is worse than failing.
 *
 * The checks are written so the JSON Schema generator can emit them: patterns
 * carry the `u` flag (core emits a `pattern` only for a Unicode RegExp) and
 * numbers use the integer and bound checks. The rules JSON Schema cannot state
 * are custom checks that the generator leaves out of the document and the
 * decoder still enforces: unique operation ids (a check on `operations`), and
 * the rules of the setup and cache sections (a runtime name once, what a
 * package manager or an install needs, a cache that can do nothing), no
 * `GITHUB_TOKEN` in the `env` of an operation that asks for the job's token,
 * artifact names unique, a `changes` artifact needing a checkout, what a
 * `packages` artifact needs, and what may not stand beside `publish`.
 *
 * @module contract/plan
 */

import type { Effect } from "effect";
import { Schema, SchemaIssue } from "effect";
import { ARTIFACT_NAME, COMMIT_SHA, MAX_ARTIFACTS } from "./changes.js";
import { PLAN_SCHEMA_IDS } from "./identity.js";
import * as packagesContract from "./packages.js";
import { MAX_PACKAGES, NpmName, PublishPackages, ReleaseVersion } from "./packages.js";
import * as setupContract from "./setup.js";
import { ExactVersion, Integrity, PlanCache, PlanSetup, belowFloor, namesNamespace } from "./setup.js";

/** The checkout depth used when a plan's `checkout` omits `depth`. */
export const DEFAULT_CHECKOUT_DEPTH = 1;

/** The repository state a plan runs against. */
export class PlanCheckout extends Schema.Class<PlanCheckout>("PlanCheckout")(
	Schema.Struct({
		ref: Schema.String.check(Schema.isPattern(/^refs\/.+/u)).annotate({
			description: "A fully qualified ref: refs/heads/..., refs/tags/... or refs/pull/<n>/head.",
		}),
		sha: Schema.String.check(Schema.isPattern(COMMIT_SHA)).annotate({
			description:
				"The forty-hex-character commit the ref must resolve to. A ref that resolves elsewhere means the head moved and the run is stale.",
		}),
		depth: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))).annotateKey({
			description: `Clone depth as an integer of 0 or more. 0 is full history. Defaults to ${DEFAULT_CHECKOUT_DEPTH}.`,
		}),
	}).annotate({
		title: "Plan checkout",
		description: "The ref and commit to check out before the operations run.",
	}),
) {}

/** An operation that runs a shell command. */
export class RunOperation extends Schema.Class<RunOperation>("RunOperation")(
	Schema.Struct({
		kind: Schema.Literal("run").annotate({
			description: "The operation kind. Version 1 has only run.",
		}),
		id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u)).annotate({
			description: "Identifies the operation in events and results. Unique within the plan.",
		}),
		name: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "Display name, shown in the log and the job summary. Not empty.",
		}),
		command: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "Run as bash --noprofile --norc -eo pipefail -c <command>.",
		}),
		cwd: Schema.optionalKey(
			// Not an absolute path, no line terminator (never a real directory name,
			// and `.` stops at one, which would hide a `..` segment behind it), and no
			// `..` segment: the path stays in the workspace.
			Schema.String.check(Schema.isPattern(/^(?!\/)(?![\s\S]*[\n\r\u2028\u2029])(?![\s\S]*(?:^|\/)\.\.(?:\/|$))/u)),
		).annotateKey({
			description:
				"Working directory relative to the workspace. An absolute path, a .. segment or a line break is refused.",
		}),
		env: Schema.optionalKey(
			// `__proto__` is an own key in JSON text and is lost when the entries are laid over the environment, so it
			// is refused here, as a `build` tool's `env` refuses it: an error says more than a variable that never arrives.
			Schema.Record(Schema.String, Schema.String).check(
				Schema.makeFilter(
					(env: Readonly<Record<string, unknown>>) =>
						Object.hasOwn(env, "__proto__") ? { path: ["__proto__"], issue: "env may not name __proto__" } : undefined,
					{ description: "No name is __proto__." },
				),
			),
		).annotateKey({
			description:
				"Variables added to the command's environment. No name is __proto__, and with githubToken none is GITHUB_TOKEN.",
		}),
		githubToken: Schema.optionalKey(Schema.Literal(true)).annotateKey({
			description:
				"Gives the command the action's token input, the job's token unless the workflow sets another, as GITHUB_TOKEN.",
		}),
		timeoutSeconds: Schema.optionalKey(
			Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
		).annotateKey({
			description: "Seconds before the process tree is killed and the operation concludes timed_out.",
		}),
	})
		.annotate({
			title: "Run operation",
			description: "Runs one shell command in the workspace.",
		})
		.check(
			Schema.makeFilter(
				(operation) =>
					operation.githubToken === true && operation.env !== undefined && Object.hasOwn(operation.env, "GITHUB_TOKEN")
						? { path: ["env", "GITHUB_TOKEN"], issue: "env may not name GITHUB_TOKEN with githubToken" }
						: undefined,
				{ description: "With githubToken, env does not name GITHUB_TOKEN." },
			),
		),
) {}

/** The operation kinds a plan may carry. Version 1 has one. */
export type Operation = RunOperation;

/** What an artifact is made of: everything the operations changed, as one changes document. */
export class ChangesSource extends Schema.Class<ChangesSource>("ChangesSource")(
	Schema.Struct({
		kind: Schema.Literal("changes").annotate({
			description:
				"changes is everything that differs from the checked-out commit after the operations, as one document.",
		}),
	}).annotate({
		title: "Changes source",
		description: "The source of an artifact. Version 1 has only changes, which needs a checkout.",
	}),
) {}

// Relative and `/`-separated, or `.` for the workspace itself: no `..` segment, no leading, trailing or doubled slash,
// no backslash, control character or line separator.
const PACKAGE_PATH =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the class is to refuse the control characters.
	/^(?!\/)(?![\s\S]*\/$)(?![\s\S]*\/\/)(?![\s\S]*(?:^|\/)\.\.(?:\/|$))[^\\\u0000-\u001f\u007f\u2028\u2029]+$/u;

/** One package to pack. */
export class PackagesSourcePackage extends Schema.Class<PackagesSourcePackage>("PackagesSourcePackage")(
	Schema.Struct({
		name: NpmName,
		version: ReleaseVersion,
		path: Schema.String.check(Schema.isPattern(PACKAGE_PATH)).annotate({
			description:
				"The package's directory relative to the workspace, or . for the workspace itself. An absolute path, a .. segment or a backslash is refused.",
		}),
	}).annotate({
		title: "Package to pack",
		description: "A package the release carries: its name, the version it must have and its directory.",
	}),
) {}

/** What an artifact is made of: the packages of a release, packed, and their index. */
export class PackagesSource extends Schema.Class<PackagesSource>("PackagesSource")(
	Schema.Struct({
		kind: Schema.Literal("packages").annotate({
			description:
				"packages packs each named package after the operations and uploads the files as one artifact and their index as another, named with -index after the artifact's name.",
		}),
		npm: Schema.Struct({
			version: ExactVersion,
			integrity: Integrity,
		})
			.annotate({
				description:
					"The npm that packs: an exact version and its integrity, as setup gives them, with the same oldest major version.",
			})
			.check(
				Schema.makeFilter(
					(npm: { readonly version: string }) => {
						const issue = belowFloor({ name: "npm", version: npm.version });
						return issue === undefined ? undefined : { path: ["version"], issue };
					},
					{ description: "npm has the major version setup.packageManager asks of it, or later." },
				),
			),
		packages: Schema.Array(PackagesSourcePackage)
			.annotate({ description: `The packages to pack: 1 to ${MAX_PACKAGES}, a name once.` })
			.check(
				Schema.isMinLength(1),
				Schema.isMaxLength(MAX_PACKAGES),
				Schema.makeFilter(
					(packages: ReadonlyArray<PackagesSourcePackage>) => {
						const names = packages.map((each) => each.name);
						const at = names.findIndex((name, index) => names.indexOf(name) !== index);
						return at === -1 ? undefined : { path: [at, "name"], issue: "a package name appears more than once" };
					},
					{ description: "A package name appears once." },
				),
			),
		dryRun: Schema.optionalKey(Schema.Literal(true)).annotateKey({
			description: "Packs and checks everything and uploads nothing.",
		}),
	}).annotate({
		title: "Packages source",
		description: "The source of an artifact of packed packages. It needs a checkout and the node runtime.",
	}),
) {}

/** An artifact to upload after the operations. */
export class PlanArtifact extends Schema.Class<PlanArtifact>("PlanArtifact")(
	Schema.Struct({
		name: Schema.String.check(Schema.isPattern(ARTIFACT_NAME)).annotate({
			description:
				"The artifact's name: lower-case letters, digits and dashes, 1 to 64 characters, starting with a letter or digit. Unique within the plan.",
		}),
		retentionDays: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 90 })).annotate({
			description: "Days the artifact is kept: an integer from 1 to 90.",
		}),
		source: Schema.Union([ChangesSource, PackagesSource]).annotate({
			description: "What the artifact is made of: changes or packages.",
		}),
	})
		.annotate({
			title: "Plan artifact",
			description: "What the action makes after the operations and uploads as an artifact of the run.",
		})
		.check(
			Schema.makeFilter(
				(artifact) =>
					// The index is uploaded as `<name>-index-<attempt>`, and the name before the attempt holds 64 characters.
					artifact.source.kind === "packages" && artifact.name.length > 58
						? { path: ["name"], issue: "a packages artifact's name is at most 58 characters" }
						: undefined,
				{ description: "The name of an artifact of source packages is at most 58 characters." },
			),
		),
) {}

/** The most bytes the artifact of a publish plan may be. */
const MAX_PUBLISH_BYTES = 100_000_000;

/** What a publish plan publishes: the packed files of an earlier run, and the packages in order. */
export class PlanPublish extends Schema.Class<PlanPublish>("PlanPublish")(
	Schema.Struct({
		artifactId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
			description: "GitHub's id of the artifact that holds the packed files.",
		}),
		maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_PUBLISH_BYTES })).annotate({
			description: `The most bytes the artifact may be: an integer from 1 to ${MAX_PUBLISH_BYTES}.`,
		}),
		packages: PublishPackages,
	}).annotate({
		title: "Plan publish",
		description: "The packed files to publish and the packages, in order. It carries no command.",
	}),
) {}

/** The first thing about a plan with `publish` that a publish plan may not have, with its path. */
const unfitForPublish = (plan: {
	readonly checkout?: unknown;
	readonly cache?: unknown;
	readonly artifacts?: unknown;
	readonly failFast?: unknown;
	readonly operations: ReadonlyArray<unknown>;
	readonly setup?: PlanSetup | undefined;
}): { readonly path: ReadonlyArray<PropertyKey>; readonly issue: string } | undefined => {
	for (const key of ["checkout", "cache", "artifacts", "failFast"] as const) {
		if (plan[key] !== undefined) return { path: [key], issue: `publish takes no ${key}` };
	}
	if (plan.operations.length > 0) return { path: ["operations"], issue: "publish takes no operation" };
	const { setup } = plan;
	if (setup === undefined) return { path: ["setup"], issue: "publish needs setup" };
	if (setup.runtimes?.length !== 1 || setup.runtimes[0]?.name !== "node") {
		return { path: ["setup", "runtimes"], issue: "publish sets up the node runtime and no other" };
	}
	if (setup.packageManager?.name !== "npm" || setup.packageManager.integrity === undefined) {
		return { path: ["setup", "packageManager"], issue: "publish needs the package manager npm with an integrity" };
	}
	for (const key of ["install", "tools"] as const) {
		if (setup[key] !== undefined) return { path: ["setup", key], issue: `publish takes no setup.${key}` };
	}
	return undefined;
};

/** A plan: what to check out, and the operations to run against it. */
export class Plan extends Schema.Class<Plan>("Plan")(
	Schema.Struct({
		$schema: Schema.Literals(PLAN_SCHEMA_IDS).annotate({
			description: "URL of the JSON Schema document that validates this plan.",
		}),
		id: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "Identifies the plan. When the action was asked for a plan-id, it must equal it.",
		}),
		checkout: Schema.optionalKey(PlanCheckout).annotateKey({
			description: "What to check out. Absent means no checkout and an empty workspace.",
		}),
		setup: Schema.optionalKey(PlanSetup).annotateKey({
			description:
				"What to set up after the checkout and before the operations: runtimes, a package manager, an install. Absent means nothing is set up.",
		}),
		cache: Schema.optionalKey(PlanCache).annotateKey({
			description:
				"The cache the install's store and every build tool's tree are read from and written to, and Turbo's remote cache. A write or a read needs setup.install or a tool of kind build in setup.tools. Absent means no cache.",
		}),
		failFast: Schema.optionalKey(Schema.Boolean).annotateKey({
			description:
				"Default false: every operation runs even after an earlier one failed. True: the rest are reported skipped.",
		}),
		artifacts: Schema.optionalKey(
			Schema.Array(PlanArtifact).check(
				Schema.isMinLength(1),
				Schema.isMaxLength(MAX_ARTIFACTS),
				Schema.makeFilter(
					(artifacts: ReadonlyArray<PlanArtifact>) =>
						new Set(artifacts.map((artifact) => artifact.name)).size === artifacts.length
							? undefined
							: "an artifact name appears more than once",
					{ description: "Artifact names are unique within the plan." },
				),
				Schema.makeFilter(
					(artifacts: ReadonlyArray<PlanArtifact>) => {
						const [packed, second] = artifacts.flatMap((artifact, index) =>
							artifact.source.kind === "packages" ? [{ name: artifact.name, index }] : [],
						);
						if (second !== undefined) {
							return { path: [second.index, "source"], issue: "a plan has one artifact of source packages" };
						}
						const taken = artifacts.findIndex((artifact) => artifact.name === `${packed?.name}-index`);
						return packed === undefined || taken === -1
							? undefined
							: { path: [taken, "name"], issue: "the name is the one the packages index is uploaded under" };
					},
					{
						description:
							"At most one artifact has source packages, and no artifact is named as it is with -index after it.",
					},
				),
			),
		).annotateKey({
			description: `What to upload after the operations: 1 to ${MAX_ARTIFACTS} artifacts, their names unique. A changes source needs checkout, and a packages source checkout and the node runtime. At most one has source packages, named X, and then none is named X-index. Absent means nothing is uploaded.`,
		}),
		publish: Schema.optionalKey(PlanPublish).annotateKey({
			description:
				"Publishes an earlier run's packed files. Such a plan has no checkout, cache, artifacts, failFast or operation, and its setup is the node runtime and the package manager npm with an integrity. Absent means nothing is published.",
		}),
		operations: Schema.Array(RunOperation)
			.annotate({
				description: "The ordered operations, possibly none. Ids are unique within the plan.",
			})
			.check(
				Schema.makeFilter(
					(operations: ReadonlyArray<RunOperation>) => {
						const seen = new Set<string>();
						for (const operation of operations) {
							if (seen.has(operation.id)) {
								return `operation id "${operation.id}" appears more than once`;
							}
							seen.add(operation.id);
						}
						return undefined;
					},
					{ description: "Operation ids are unique within the plan." },
				),
			),
	})
		.annotate({
			title: "Silk plan",
			description:
				"A plan for the silk-action executor: what to check out, what to set up, the operations to run, in order, and what to upload after them. Or, with publish, what to publish.",
		})
		.check(
			Schema.makeFilter(
				(plan) =>
					plan.cache !== undefined &&
					// Turbo access alone names no namespace, so it needs nothing from setup.
					namesNamespace(plan.cache) &&
					plan.setup?.install === undefined &&
					!(plan.setup?.tools ?? []).some((tool) => tool.kind === "build")
						? { path: ["cache"], issue: "cache needs setup.install or a build tool" }
						: undefined,
				{
					description:
						"A cache that names a namespace needs setup.install or a tool of kind build in setup.tools: what is cached is the install's store or a built tool's tree.",
				},
			),
			Schema.makeFilter(
				(plan) =>
					plan.checkout === undefined && (plan.artifacts ?? []).some((artifact) => artifact.source.kind === "changes")
						? { path: ["artifacts"], issue: "a changes artifact needs checkout" }
						: undefined,
				{
					description: "An artifact of source changes needs checkout: the changes are against the checked-out commit.",
				},
			),
			Schema.makeFilter(
				(plan) => {
					if (!(plan.artifacts ?? []).some((artifact) => artifact.source.kind === "packages")) return undefined;
					if (plan.checkout === undefined) return { path: ["artifacts"], issue: "a packages artifact needs checkout" };
					return plan.setup?.runtimes?.some((runtime) => runtime.name === "node")
						? undefined
						: { path: ["artifacts"], issue: "a packages artifact needs the node runtime" };
				},
				{ description: "An artifact of source packages needs checkout and the node runtime in setup.runtimes." },
			),
			Schema.makeFilter((plan) => (plan.publish === undefined ? undefined : unfitForPublish(plan)), {
				description:
					"With publish there is no checkout, cache, artifacts or failFast, operations is empty, and setup is the node runtime and the package manager npm with an integrity, and nothing else.",
			}),
		),
) {}

/**
 * Decodes an unknown value into a {@link Plan}, strictly: an unknown key
 * anywhere is an error.
 */
export const decodePlan: (input: unknown) => Effect.Effect<Plan, Schema.SchemaError> = Schema.decodeUnknownEffect(
	Plan,
	{
		onExcessProperty: "error",
	},
);

/** The most characters of a key the contract does not define that {@link issuePaths} carries. */
export const MAX_KEY_LENGTH = 64;

/** What {@link issuePaths} appends to a key it cut at {@link MAX_KEY_LENGTH}. */
export const KEY_ELLIPSIS = "\u2026";

/**
 * One step of where a plan failed to decode.
 *
 * @remarks
 * `Key` is a name the contract defines. `Index` is a position in an array.
 * `Other` is a key the contract does not define (an unknown key, an `env`
 * name): the plan's own text, so it is carried as data for each sink to make
 * inert, bounded here by {@link boundKey}.
 *
 * **The test for `Key` is by name, not by position.** The set of names is every
 * field of {@link Plan}, {@link PlanCheckout}, {@link RunOperation} and the setup and cache classes, read from
 * their schemas, whatever the depth. So a misplaced contract name (a top-level
 * `command`) or an `env` variable that is called like a field (`id`) is a `Key`
 * and is shown unquoted, like a field; any other name is `Other` and is shown
 * quoted. Either way the text is one the contract itself spells, so it is inert.
 * A position-aware test would need the nesting of the contract written down a
 * second time, beside the schemas that already state it.
 */
export type PathSegment =
	| { readonly _tag: "Key"; readonly name: string }
	| { readonly _tag: "Index"; readonly index: number }
	| { readonly _tag: "Other"; readonly name: string };

/** Where a plan failed to decode, from the document's root. Empty is the plan itself (it is not an object). */
export type IssuePath = ReadonlyArray<PathSegment>;

/** The field names of every schema in `module` that has fields (every `Schema.Class` and struct it exports). */
const fieldNamesOf = (module: Record<string, unknown>): ReadonlyArray<string> =>
	Object.values(module).flatMap((exported) => {
		const fields = (exported as { readonly fields?: unknown } | null)?.fields;
		return typeof fields === "object" && fields !== null ? Object.keys(fields) : [];
	});

/**
 * Every key the plan contract defines, at any depth.
 *
 * @remarks
 * The setup and cache classes are read from everything `./setup.js` exports, so a class added there is known without
 * being listed. The classes of this file are listed; `plan.test.ts` fails when one of them (or any class of either
 * module) has a field that is missing here, since a missing key would show a contract name quoted as if it were the
 * plan's own text.
 */
export const KNOWN_KEYS: ReadonlySet<string> = new Set([
	...Object.keys(Plan.fields),
	...Object.keys(PlanCheckout.fields),
	...Object.keys(RunOperation.fields),
	...Object.keys(PlanArtifact.fields),
	...Object.keys(ChangesSource.fields),
	...Object.keys(PackagesSource.fields),
	...Object.keys(PackagesSourcePackage.fields),
	...Object.keys(PlanPublish.fields),
	...fieldNamesOf(packagesContract),
	...fieldNamesOf(setupContract),
]);

/**
 * A key from the plan, bounded: at most {@link MAX_KEY_LENGTH} characters
 * (Unicode code points, so a surrogate pair is never cut in two), and when it
 * was longer, those characters then {@link KEY_ELLIPSIS}. An empty key stays
 * empty.
 */
export const boundKey = (key: string): string => {
	const characters = Array.from(key);
	return characters.length <= MAX_KEY_LENGTH ? key : `${characters.slice(0, MAX_KEY_LENGTH).join("")}${KEY_ELLIPSIS}`;
};

const toStandard = SchemaIssue.makeFormatterStandardSchemaV1();

const segmentOf = (entry: PropertyKey | { readonly key: PropertyKey }): PathSegment => {
	const key = typeof entry === "object" ? entry.key : entry;
	if (typeof key === "number") return { _tag: "Index", index: key };
	// A property key from a JSON document is a string; `String` also covers a symbol the types allow.
	const name = String(key);
	return KNOWN_KEYS.has(name) ? { _tag: "Key", name } : { _tag: "Other", name: boundKey(name) };
};

/**
 * Where a plan failed to decode: one path per distinct failing location, in
 * the order the decoder reported them, and nothing else.
 *
 * @remarks
 * A plan may be untrusted input, so no value from the document appears: not
 * the value that failed, and not the decoder's message (which can quote it).
 * What remains is structure: the contract's own key names, array indexes, and
 * keys the contract does not define, carried as `Other` data and bounded by
 * {@link boundKey}. This module only describes the failure; every sink decides
 * how to make an `Other` key inert where it renders it (see `format.ts`).
 */
export const issuePaths = (error: Schema.SchemaError): ReadonlyArray<IssuePath> => {
	const seen = new Set<string>();
	const paths: Array<IssuePath> = [];
	for (const { path } of toStandard(error.issue).issues) {
		const segments = (path ?? []).map(segmentOf);
		const identity = JSON.stringify(segments);
		if (!seen.has(identity)) {
			seen.add(identity);
			paths.push(segments);
		}
	}
	return paths;
};
