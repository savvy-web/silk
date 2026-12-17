/**
 * The schema of `.config/silk.toml`, a repository's Silk configuration.
 *
 * @remarks
 * Plain Effect Schema with no Node import, so the bot (a Worker) and the CLI
 * decode the same file the same way. The published JSON Schema document,
 * `schemas/<version>/config.json`, is generated from {@link SilkConfig}; its
 * hosted identity lives beside the action's in `action/src/contract/identity.ts`.
 *
 * Objects are closed: an unknown key is a decode error, so a typo in the file
 * fails loudly instead of falling back to a default.
 *
 * @module config/SilkConfig
 */

import type { Effect } from "effect";
import { Schema } from "effect";

/** The `[commit]` table: how commit messages are checked. Each key is the {@link SilkCommitRules} option of the same name. */
export class SilkCommitConfig extends Schema.Class<SilkCommitConfig>("SilkCommitConfig")(
	Schema.Struct({
		dco: Schema.optionalKey(Schema.Boolean).annotateKey({
			description: "Require a Signed-off-by trailer (the DCO). Default false.",
		}),
		scopes: Schema.optionalKey(Schema.Array(Schema.String)).annotateKey({
			description: "The allowed scopes. When non-empty, only these scopes are accepted, tdd scopes included.",
		}),
		noMarkdown: Schema.optionalKey(Schema.Boolean).annotateKey({
			description: "Ban markdown in the subject and the body. Default true.",
		}),
		proseOnly: Schema.optionalKey(Schema.Boolean).annotateKey({
			description: "Ban lists in the body, so it reads as prose. Default false.",
		}),
		bodyMaxLineLength: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotateKey({
			description: "The longest body line, in code points. Default 300.",
		}),
	}).annotate({ description: "How commit messages are checked." }),
) {}

/** A repository's `.config/silk.toml`. Every table is optional. */
export class SilkConfig extends Schema.Class<SilkConfig>("SilkConfig")(
	Schema.Struct({
		$schema: Schema.optionalKey(Schema.String).annotateKey({
			description: "URL of the JSON Schema document that validates this file, for editors.",
		}),
		commit: Schema.optionalKey(SilkCommitConfig),
	}).annotate({
		title: "Silk configuration",
		description: [
			"A repository's Silk configuration, read from .config/silk.toml.",
			"https://github.com/savvy-web/silk",
		].join("\n"),
	}),
) {}

/**
 * Decode a parsed `.config/silk.toml` (its TOML already read into a value).
 *
 * @remarks
 * Closedness is a decode option in Effect v4, not part of the schema, so every
 * reader goes through this function: it fails on a key the schema does not
 * declare, matching the published JSON Schema, which is closed.
 */
export const decodeSilkConfig: (input: unknown) => Effect.Effect<SilkConfig, Schema.SchemaError> =
	Schema.decodeUnknownEffect(SilkConfig, { onExcessProperty: "error" });
