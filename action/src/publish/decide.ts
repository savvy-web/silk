/**
 * What to do about one version on one registry, from what the registry says it holds.
 *
 * @module publish/decide
 */

/**
 * What a registry was seen to hold for a version. `Present` without an integrity is a version the registry states no
 * digest for; `Unreadable` is no answer, which is never `Absent`.
 */
export type Seen =
	| { readonly _tag: "Absent" }
	| { readonly _tag: "Present"; readonly integrity: string | undefined }
	| { readonly _tag: "Unreadable" };

/**
 * `publish` for an absent version, `present` for one with `integrity`, `digest-differs` for any other that is there (one
 * with no integrity cannot be shown to be ours), and `registry-unreadable` when there was no answer.
 */
export const decide = (
	seen: Seen,
	integrity: string,
): "publish" | "present" | "digest-differs" | "registry-unreadable" => {
	switch (seen._tag) {
		case "Absent":
			return "publish";
		case "Present":
			return seen.integrity === integrity ? "present" : "digest-differs";
		case "Unreadable":
			return "registry-unreadable";
	}
};
