import { Effect, Schema } from "effect";
import { ReleaseChannelError } from "../errors/ReleaseChannelError.js";

/**
 * Whether `publishConfig.targets` declares at least one target in the keyed-map form.
 *
 * @remarks
 * An empty map, and the legacy array form, declare none.
 * @public
 */
export const isTargetsMap = (targets: unknown): targets is Readonly<Record<string, unknown>> =>
	typeof targets === "object" && targets !== null && !Array.isArray(targets) && Object.keys(targets).length > 0;

/**
 * Whether a `package.json` is published under the silk rules.
 *
 * @remarks
 * `private: true` is the norm in a silk workspace, so `publishConfig` decides first: a non-empty
 * keyed `targets` map, or an `access` of `"public"` or `"restricted"`. Without either, only a
 * package that is not `private: true` is published.
 * @public
 */
export const isPublished = (manifest: { readonly private?: unknown; readonly publishConfig?: unknown }): boolean => {
	const config = manifest.publishConfig;
	if (typeof config === "object" && config !== null) {
		if ("targets" in config && isTargetsMap(config.targets)) return true;
		if ("access" in config && (config.access === "public" || config.access === "restricted")) return true;
	}
	return manifest.private !== true;
};

/**
 * Which release versions a publish target receives (mirrors the bundler's `ReleaseChannel`).
 *
 * @remarks
 * `"all"` takes every version, `"stable"` only versions without a SemVer prerelease suffix, and
 * `"prerelease"` only versions with one. An undeclared value reads as `"all"`.
 * @public
 */
export type ReleaseChannel = "all" | "stable" | "prerelease";

/**
 * The prerelease part of a version (after the first `-`, before any `+build`), or `undefined` for a final version.
 *
 * @public
 */
export const prereleaseOf = (version: string): string | undefined => {
	const plus = version.indexOf("+");
	const core = plus === -1 ? version : version.slice(0, plus);
	const dash = core.indexOf("-");
	return dash === -1 ? undefined : core.slice(dash + 1);
};

/**
 * True when a version carries a SemVer prerelease suffix (`1.2.0-rc.1`). Build metadata is ignored.
 *
 * @public
 */
export const isPrerelease = (version: string): boolean => prereleaseOf(version) !== undefined;

/**
 * Whether a target with this {@link ReleaseChannel} receives the given version.
 *
 * @public
 */
export const receivesRelease = (releases: ReleaseChannel, version: string): boolean =>
	releases === "all" || isPrerelease(version) === (releases === "prerelease");

const RELEASE_CHANNELS: ReadonlyArray<unknown> = ["all", "stable", "prerelease"];

/**
 * Read a declared `releases` value: absent is `"all"`, and a present one must be a known channel.
 *
 * @param pkg - The package's name, for the error.
 * @param id - The `publishConfig.targets` key that declared the value, when there is one.
 * @param releases - The value as read from disk.
 * @public
 */
export const releaseChannelOf = (
	pkg: string,
	id: string | undefined,
	releases: unknown,
): Effect.Effect<ReleaseChannel, ReleaseChannelError> => {
	if (releases === undefined) return Effect.succeed("all");
	if (RELEASE_CHANNELS.includes(releases)) return Effect.succeed(releases as ReleaseChannel);
	return Effect.fail(
		new ReleaseChannelError({ pkg, id: id ?? "(unkeyed)", value: JSON.stringify(releases) ?? String(releases) }),
	);
};

const PROVENANCE_HOSTS: ReadonlySet<string> = new Set(["registry.npmjs.org", "npm.pkg.github.com"]);

/**
 * Whether a registry takes npm-style SLSA provenance, for a target that declares nothing about it.
 *
 * @remarks
 * The npm public registry and GitHub Packages both accept attestations through the Sigstore/OIDC
 * trusted-publishing flow. JSR and custom registries do not. Matching is by the exact hostname, never a
 * substring, so `https://evil.example/registry.npmjs.org` is not opted in; a bare hostname is read as `https`.
 * @public
 */
export const provenanceForRegistry = (registry: string): boolean => {
	const normalized = /^[a-z]+:\/\//i.test(registry) ? registry : `https://${registry}`;
	return URL.canParse(normalized) && PROVENANCE_HOSTS.has(new URL(normalized).hostname.toLowerCase());
};

/**
 * A resolved byte-variant group from the bundler's `dist/prod/targets.json` binding.
 * @public
 */
export interface TargetGroupBinding {
	/** Group folder id; the group's bytes live at `dir`. */
	readonly id: string;
	/** The `package.json.name` this group's manifest carries. */
	readonly name: string;
	/** The group's pkg output dir, relative to the package root (e.g. `dist/prod/npm/pkg`). */
	readonly dir: string;
}

/**
 * A resolved registry target from the bundler's `dist/prod/targets.json` binding (one per `publishConfig.targets` key).
 * @public
 */
export interface TargetBinding {
	/** The `publishConfig.targets` key (`npm`, `github`, …). */
	readonly id: string;
	/** The group id whose bytes this target deploys. */
	readonly group: string;
	/** The resolved name for that group. */
	readonly name: string;
	/** The resolved registry endpoint. */
	readonly registry: string;
	/**
	 * Which release versions this target receives. The bundler always writes it; a binding from a
	 * bundler that predates the field omits it, which reads as `"all"`.
	 */
	readonly releases?: ReleaseChannel;
	/**
	 * The declared provenance override. Absent when none was declared, or in a binding from a
	 * bundler that predates the field; either way the target object's own `provenance` applies,
	 * then the registry default.
	 */
	readonly provenance?: boolean;
}

/**
 * The `dist/prod/targets.json` binding the bundler emits for the release action to consume.
 *
 * @remarks
 * Written by the prod build (`effected package build`, formerly `@savvy-web/bundler`'s `--target prod`). `groups` is the distinct
 * byte-variant build set; `targets` binds every declared registry target to one group.
 * `npm: true` + `github: true` collapse into one scoped-name group deployed to two
 * registries (one group, two targets).
 * @public
 */
export interface TargetsBinding {
	readonly groups: ReadonlyArray<TargetGroupBinding>;
	readonly targets: ReadonlyArray<TargetBinding>;
}

/**
 * Structural decoder for {@link (TargetsBinding:interface)}.
 *
 * @remarks
 * `releases` is decoded as `unknown` on purpose: an unrecognised channel must surface as a typed
 * `ReleaseChannelError` from {@link releaseChannelOf} (which names the package and target), not
 * collapse into a missing binding here. Every other field is validated structurally.
 */
const TargetsBindingSchema = Schema.Struct({
	groups: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, dir: Schema.String })),
	targets: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			group: Schema.String,
			name: Schema.String,
			registry: Schema.String,
			releases: Schema.optionalKey(Schema.Unknown),
			provenance: Schema.optionalKey(Schema.Boolean),
		}),
	),
});

type DecodedTargetsBinding = typeof TargetsBindingSchema.Type;

// Drift guard, in two halves. Assignability catches a field retyped on the interface or dropped from the
// schema. It cannot catch a field added to the interface alone (extra properties are assignable), and
// decode would then strip that key while the cast on TargetsBinding claims it is present. So the key
// check below requires every interface key to exist in the schema; on a miss its type becomes the missing
// key names and `true` fails to compile.
const _bindingMatchesSchema = (b: TargetsBinding): DecodedTargetsBinding => b;
type UnschemaedKeys =
	| Exclude<keyof TargetGroupBinding, keyof DecodedTargetsBinding["groups"][number]>
	| Exclude<keyof TargetBinding, keyof DecodedTargetsBinding["targets"][number]>;
const _noUnschemaedKeys: [UnschemaedKeys] extends [never] ? true : UnschemaedKeys = true;
void _bindingMatchesSchema;
void _noUnschemaedKeys;

/**
 * Schema for the `dist/prod/targets.json` binding; see the interface of the same name.
 *
 * @public
 */
// Narrows only `releases` (decoded as `unknown`), which `releaseChannelOf` validates downstream.
export const TargetsBinding = TargetsBindingSchema as Schema.Codec<TargetsBinding>;

/**
 * Decode the contents of a `dist/prod/targets.json` file.
 *
 * @public
 */
export const decodeTargetsBinding: (json: string) => Effect.Effect<TargetsBinding, Schema.SchemaError> =
	Schema.decodeEffect(Schema.fromJsonString(TargetsBinding));
