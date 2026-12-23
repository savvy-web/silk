/**
 * The changes document: everything a plan's operations changed, as the one
 * file an artifact of source `changes` holds.
 *
 * @remarks
 * This is the one contract document that carries file content. It is a
 * document of its own: no event and no run result holds any of it.
 *
 * The artifact's name pattern and the bounds it shares with the plan and the
 * result are here too. That paths are unique and sorted is a custom check the
 * JSON Schema generator leaves out, so the descriptions say it in words. The
 * document's size limit, {@link MAX_CHANGES_BYTES}, is a bound on its bytes
 * that no schema check holds: the writer of the document enforces it.
 *
 * @module contract/changes
 */

import { Schema } from "effect";
import { ChangesIdentity } from "./identity.js";

/** The name of the changes document inside its artifact. */
export const CHANGES_FILE = "changes.json";

/** The most paths a changes document holds. A rename is two. */
export const MAX_CHANGED_PATHS = 2_000;

/** The most bytes a changes document is. */
export const MAX_CHANGES_BYTES = 10_000_000;

/** The most artifacts a plan names. */
export const MAX_ARTIFACTS = 10;

const NAME = "[a-z0-9][a-z0-9-]{0,63}";

/** An artifact's name as a plan gives it. */
export const ARTIFACT_NAME = new RegExp(`^${NAME}$`, "u");

/** The name an artifact is uploaded under: the plan's name, a dash and the run attempt. */
export const UPLOADED_ARTIFACT_NAME = new RegExp(`^${NAME}-[1-9][0-9]*$`, "u");

/** A full commit id. */
export const COMMIT_SHA = /^[0-9a-f]{40}$/u;

// Relative and `/`-separated: not empty, no leading, trailing or doubled slash, no `.` or `..` segment, no NUL. Any
// other character is a legal file name git can list (a line break, a quote, a backslash), so none is refused.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the class is to refuse the NUL.
const CHANGED_PATH = /^(?!\/)(?![\s\S]*\/$)(?![\s\S]*\/\/)(?![\s\S]*(?:^|\/)\.{1,2}(?:\/|$))[^\u0000]+$/u;

const ChangedPath = Schema.String.check(Schema.isPattern(CHANGED_PATH)).annotate({
	description:
		"A path relative to the workspace, its segments joined by a slash: none empty (so no leading, trailing or doubled slash), none . or .., and no NUL.",
});

/** One changed path: its new content, or that it was deleted. */
export const ChangedFile = Schema.Union([
	Schema.Struct({
		path: ChangedPath,
		content: Schema.String.annotate({ description: "The whole of the file's new content, as UTF-8 text." }),
	}).annotate({ description: "A file that was added or changed." }),
	Schema.Struct({
		path: ChangedPath,
		deleted: Schema.Literal(true).annotate({ description: "Always true: the path no longer holds a file." }),
	}).annotate({ description: "A file that was deleted." }),
]).annotate({ description: "One changed path." });

/** One changed path: its new content, or that it was deleted. */
export type ChangedFile = typeof ChangedFile.Type;

/** The changes document. */
export class ChangesDocument extends Schema.Class<ChangesDocument>("ChangesDocument")(
	Schema.Struct({
		$schema: Schema.Literal(ChangesIdentity.$id).annotate({
			description: "URL of the JSON Schema document that validates this document.",
		}),
		commit: Schema.String.check(Schema.isPattern(COMMIT_SHA)).annotate({
			description: "The forty-hex-character commit the changes are against: the one that was checked out.",
		}),
		files: Schema.Array(ChangedFile)
			.annotate({
				description: `The changed paths, at most ${MAX_CHANGED_PATHS}. Each path appears once, and they are sorted by UTF-16 code unit; this schema does not check the order or the uniqueness. A rename is one deleted path and one new one.`,
			})
			.check(
				Schema.isMaxLength(MAX_CHANGED_PATHS),
				Schema.makeFilter(
					(files: ReadonlyArray<ChangedFile>) => {
						// `<` on strings compares code units, so strictly ascending is both sorted and unique.
						const at = files.findIndex((file, index) => index > 0 && !((files[index - 1]?.path ?? "") < file.path));
						return at === -1
							? undefined
							: { path: [at, "path"], issue: "paths must be unique and sorted by code unit" };
					},
					{ description: "Paths are unique and sorted by code unit." },
				),
			),
	}).annotate({
		title: "Silk changes",
		description: [
			`What a silk-action run's operations changed, against the commit that was checked out. It is the one file, ${CHANGES_FILE}, of an artifact of source changes, at most ${MAX_CHANGES_BYTES} bytes.`,
			"https://github.com/savvy-web/silk",
		].join("\n"),
	}),
) {}
