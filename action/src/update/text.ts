/**
 * The one place text and lists of an update are made to fit what the report can carry.
 *
 * @remarks
 * A name or a version of an update comes from a repository's files or a registry, and the contract takes printable
 * ASCII with no quote and no backslash, not empty, within a length, and lists within a count. Every value of the
 * report goes through here; the files are written from the unchanged text.
 *
 * @module update/text
 */

const UNFIT = /[^\x20-\x7e]|["\\]/g;

/** `value` as the report takes it: each character it cannot hold is `?`, cut to `maximum`, never empty. */
export const reportText = (value: string, maximum: number): string => {
	const fit = value.replace(UNFIT, "?").slice(0, maximum);
	return fit === "" ? "?" : fit;
};

/** At most `maximum` entries of `items`, and how many were left out. */
export const cutList = <A>(
	items: ReadonlyArray<A>,
	maximum: number,
): { readonly kept: ReadonlyArray<A>; readonly omitted: number } => ({
	kept: items.slice(0, maximum),
	omitted: Math.max(0, items.length - maximum),
});
