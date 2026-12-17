// Schemas for the JSON stdin envelopes Claude passes to plugin hooks.
//
// These are intentionally permissive — `Schema.Unknown` is used for fields
// we don't inspect (the agent may add unknown keys; we don't want a forward-
// compatibility break to make the hook fail).
import { Schema } from "effect";

/**
 * The stdin envelope Claude passes to a `PreToolUse` hook.
 *
 * @public
 */
export const PreToolUseEnvelope = Schema.Struct({
	hook_event_name: Schema.Literal("PreToolUse"),
	tool_name: Schema.String,
	tool_input: Schema.Record(Schema.String, Schema.Unknown),
});
/**
 * The stdin envelope Claude passes to a `PreToolUse` hook.
 *
 * @public
 */
export type PreToolUseEnvelope = Schema.Schema.Type<typeof PreToolUseEnvelope>;

/**
 * The stdin envelope Claude passes to a `PostToolUse` hook.
 *
 * @public
 */
export const PostToolUseEnvelope = Schema.Struct({
	hook_event_name: Schema.Literal("PostToolUse"),
	tool_name: Schema.String,
	tool_input: Schema.Record(Schema.String, Schema.Unknown),
	tool_response: Schema.Struct({
		interrupted: Schema.optional(Schema.Boolean),
		exit_code: Schema.optional(Schema.Number),
		stdout: Schema.optional(Schema.String),
		stderr: Schema.optional(Schema.String),
	}),
});
/**
 * The stdin envelope Claude passes to a `PostToolUse` hook.
 *
 * @public
 */
export type PostToolUseEnvelope = Schema.Schema.Type<typeof PostToolUseEnvelope>;

/**
 * The stdin envelope Claude passes to a `SessionStart` hook.
 *
 * @public
 */
export const SessionStartEnvelope = Schema.Struct({
	hook_event_name: Schema.Literal("SessionStart"),
	source: Schema.optional(Schema.String),
});
/**
 * The stdin envelope Claude passes to a `SessionStart` hook.
 *
 * @public
 */
export type SessionStartEnvelope = Schema.Schema.Type<typeof SessionStartEnvelope>;
