/**
 * What a release is made of: the packages, the registries each goes to and the
 * digests of their files. A build that packs a release writes it as the index
 * inside its artifact, and a publish plan names its packages the same way.
 *
 * @remarks
 * No field holds free text: names, versions, addresses, bare file names,
 * digests and sizes, each a pattern, a bound or a closed set. The rules between
 * entries (a name once, what `dependsOn` and `requires` may name) are custom
 * checks that the JSON Schema generator leaves out, so the descriptions say
 * them in words.
 *
 * @module contract/packages
 */

import { Schema } from "effect";
import { COMMIT_SHA } from "./changes.js";
import { PackagesIdentity } from "./identity.js";
import { MAX_URL_LENGTH } from "./setup.js";

/** The name of the index inside its artifact. */
export const PACKAGES_FILE = "packages.json";

/** The most packages one release holds. */
export const MAX_PACKAGES = 100;

/** The most registries one package goes to. */
export const MAX_TARGETS = 10;

// The names npm takes for a new package: lower case, a scope or none, neither part starting with a dot or underscore.
const NPM_NAME = /^(?:@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9-][a-z0-9._-]*$/u;

// An exact version with no pre-release and no build part.
const RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

// `https:`, or `http:` on this machine for a registry a test starts; no query and no
// fragment in either, and no user, which the host of both forms leaves no room for.
const REGISTRY_URL =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the classes is to refuse the control characters.
	/^(?:https:\/\/[^\s\\/?#@\u0000-\u001f\u007f]+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?)(?:\/[^\s\\?#\u0000-\u001f\u007f]*)?$/u;

// One path segment: not `.` or `..`, with no slash, backslash, control character or line separator.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the class is to refuse the control characters.
const BARE_FILE = /^(?!\.{1,2}$)[^/\\\u0000-\u001f\u007f\u2028\u2029]+$/u;

const SHA256 = /^[0-9a-f]{64}$/u;

// 64 bytes are 86 base64 characters and two of padding.
const NPM_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/u;

/** An npm package name, as a schema. */
export const NpmName = Schema.String.check(Schema.isPattern(NPM_NAME), Schema.isMaxLength(214)).annotate({
	description:
		"An npm package name, scoped or not: lower-case letters, digits, dots, underscores and dashes, at most 214 characters, neither the scope nor the name starting with a dot or underscore.",
});

/** A version a release may carry, as a schema. */
export const ReleaseVersion = Schema.String.check(Schema.isPattern(RELEASE_VERSION)).annotate({
	description: "An exact version, major.minor.patch. A pre-release, a range or a tag is refused.",
});

/** A registry's address, as a schema. */
export const RegistryUrl = Schema.String.check(
	Schema.isPattern(REGISTRY_URL),
	Schema.isMaxLength(MAX_URL_LENGTH),
).annotate({
	description: `A registry's address: https, or http on 127.0.0.1 or localhost, with no user or password, no query, no fragment, no whitespace and no backslash, at most ${MAX_URL_LENGTH} characters.`,
});

const BareFile = Schema.String.check(Schema.isPattern(BARE_FILE), Schema.isMaxLength(255)).annotate({
	description: "A file name in the artifact: no directory, not . or .., at most 255 characters.",
});

const Sha256 = Schema.String.check(Schema.isPattern(SHA256)).annotate({
	description: "The SHA-256 of the file's bytes, as 64 lower-case hex characters.",
});

/** One file of a package. */
export class PackageFile extends Schema.Class<PackageFile>("PackageFile")(
	Schema.Struct({
		file: BareFile,
		sha256: Sha256,
		size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: "The file's size in bytes." }),
	}).annotate({
		title: "Package file",
		description: "One file of a package, by name, digest and size.",
	}),
) {}

/** One registry a package goes to, and the tarball it gets. */
export class PackageTarget extends Schema.Class<PackageTarget>("PackageTarget")(
	Schema.Struct({
		name: NpmName.annotate({ description: "The name the package has on this registry." }),
		registry: RegistryUrl,
		access: Schema.Literals(["public", "restricted"]).annotate({ description: "Who may read the package." }),
		provenance: Schema.Boolean.annotate({ description: "Whether it is published with provenance." }),
		file: BareFile.annotate({ description: "The tarball in the artifact: a file name with no directory." }),
		sha256: Sha256,
		integrity: Schema.String.check(Schema.isPattern(NPM_INTEGRITY)).annotate({
			description: "The tarball's integrity as a registry states it: sha512- and 88 base64 characters.",
		}),
	}).annotate({
		title: "Package target",
		description: "One registry a package goes to, and the tarball it gets, with its digests.",
	}),
) {}

/** A package of the same repository that a release needs on a registry and does not carry. */
export class PackageRequirement extends Schema.Class<PackageRequirement>("PackageRequirement")(
	Schema.Struct({
		name: NpmName,
		version: ReleaseVersion,
	}).annotate({
		title: "Package requirement",
		description: "A package of the same repository that is not in the release, at the version it must exist at.",
	}),
) {}

/** A registry's address as it is compared: the host's case, a default port and a trailing slash do not make another one. */
export const sameRegistryAs = (registry: string): string =>
	(URL.canParse(registry) ? new URL(registry).href : registry).replace(/\/+$/u, "");

const releaseFields = {
	name: NpmName,
	version: ReleaseVersion,
	dependsOn: Schema.Array(NpmName).annotate({
		description: "The packages of this release it depends on, by name.",
	}),
	requires: Schema.Array(PackageRequirement).annotate({
		description: "The packages of the same repository it depends on that are not in this release.",
	}),
	targets: Schema.Array(PackageTarget)
		.annotate({
			description: `The registries it goes to: 1 to ${MAX_TARGETS}, each once, whatever the case of its host or a trailing slash.`,
		})
		.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_TARGETS),
			Schema.makeFilter(
				(targets: ReadonlyArray<PackageTarget>) => {
					const registries = targets.map((target) => sameRegistryAs(target.registry));
					const at = registries.findIndex((registry, index) => registries.indexOf(registry) !== index);
					return at === -1 ? undefined : { path: [at, "registry"], issue: "a registry appears more than once" };
				},
				{ description: "Two targets do not name the same registry." },
			),
		),
};

/** One package of a release, as a publish plan names it. */
export class ReleasePackage extends Schema.Class<ReleasePackage>("ReleasePackage")(
	Schema.Struct(releaseFields).annotate({
		title: "Release package",
		description: "One package of a release: what it needs and where it goes.",
	}),
) {}

/** One package as the index holds it: with every file a release of it carries. */
export class IndexedPackage extends Schema.Class<IndexedPackage>("IndexedPackage")(
	Schema.Struct({
		...releaseFields,
		files: Schema.Array(PackageFile).annotate({ description: "Every file a release of the package carries." }),
	}).annotate({
		title: "Indexed package",
		description: "One package of a release, with every file its release carries.",
	}),
) {}

interface Named {
	readonly name: string;
	readonly dependsOn: ReadonlyArray<string>;
	readonly requires: ReadonlyArray<{ readonly name: string }>;
}

/**
 * The first entry that breaks a rule between the packages of one list, with its path: a name used twice, a `dependsOn`
 * that names no package `known` allows, or a `requires` that names a package of the list.
 */
const brokenBetween = (
	packages: ReadonlyArray<Named>,
	known: (name: string, at: number) => boolean,
	unknown: string,
): { readonly path: ReadonlyArray<PropertyKey>; readonly issue: string } | undefined => {
	const names = packages.map((each) => each.name);
	for (const [at, each] of packages.entries()) {
		if (names.indexOf(each.name) !== at) return { path: [at, "name"], issue: "a package name appears more than once" };
		const dependency = each.dependsOn.findIndex((name) => !known(name, at));
		if (dependency !== -1) return { path: [at, "dependsOn", dependency], issue: unknown };
		const required = each.requires.findIndex((requirement) => names.includes(requirement.name));
		if (required !== -1) {
			return { path: [at, "requires", required, "name"], issue: "requires names a package of the release" };
		}
	}
	return undefined;
};

/** The packages of a publish plan, in the order they are published. */
export const PublishPackages = Schema.Array(ReleasePackage)
	.annotate({
		description: `The packages in the order they are published: 1 to ${MAX_PACKAGES}, a name once, each dependsOn naming a package before it, and no requires naming one of them.`,
	})
	.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_PACKAGES),
		Schema.makeFilter(
			(packages: ReadonlyArray<ReleasePackage>) =>
				brokenBetween(
					packages,
					(name, at) => packages.slice(0, at).some((earlier) => earlier.name === name),
					"dependsOn must name a package before this one",
				),
			{
				description: "A name appears once, dependsOn names a package before it, and requires names none of the list.",
			},
		),
	);

const IndexedPackages = Schema.Array(IndexedPackage)
	.annotate({
		description: `The packages: 1 to ${MAX_PACKAGES}, a name once, each dependsOn naming another of them and no requires naming one of them.`,
	})
	.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_PACKAGES),
		Schema.makeFilter(
			(packages: ReadonlyArray<IndexedPackage>) =>
				brokenBetween(
					packages,
					(name, at) => packages.some((other, index) => index !== at && other.name === name),
					"dependsOn must name another package of the release",
				),
			{
				description:
					"A name appears once, dependsOn names another package of the list, and requires names none of them.",
			},
		),
	);

/** The index of a packed release. */
export class PackagesDocument extends Schema.Class<PackagesDocument>("PackagesDocument")(
	Schema.Struct({
		$schema: Schema.Literal(PackagesIdentity.$id).annotate({
			description: "URL of the JSON Schema document that validates this document.",
		}),
		commit: Schema.String.check(Schema.isPattern(COMMIT_SHA)).annotate({
			description: "The forty-hex-character commit the packages were built from: the one that was checked out.",
		}),
		packages: IndexedPackages,
	}).annotate({
		title: "Silk packages",
		description: [
			`The packages a silk-action run packed. It is the file ${PACKAGES_FILE} of the index artifact of source packages.`,
			"https://github.com/savvy-web/silk",
		].join("\n"),
	}),
) {}
