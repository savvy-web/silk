/**
 * A scenario: what to do to one test repository and what the bot must report for each phase.
 */
import { CheckConclusion } from "@effected/github";
import type { Effect } from "effect";
import { Schema } from "effect";

/** What a phase must observe: each bot check run by name, with its conclusion. */
export const Expectation = Schema.Struct({
	checks: Schema.Record(Schema.String, CheckConclusion),
	/** The exact title a check's output must have, by check name. */
	titles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	/** A title a completed check's output must not have, by check name. */
	notTitles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type Expectation = typeof Expectation.Type;

/** A phase the runner judges, or one the bot does not handle yet. */
export const Phase = Schema.Union([
	Schema.TaggedStruct("active", {
		expect: Expectation,
		/** How long to wait for the bot, for each commit. */
		deadlineSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
		/** A second commit, pushed once the first passes, and what its checks must show. Its files are `files-again/`. */
		again: Schema.optionalKey(Schema.Struct({ commitMessage: Schema.String, expect: Expectation })),
	}),
	Schema.TaggedStruct("pending", { reason: Schema.String }),
]);
export type Phase = typeof Phase.Type;

/** How a run starts. One member for now; later triggers join the union. */
export const Trigger = Schema.Union([
	Schema.TaggedStruct("open-pr", {
		title: Schema.String,
		commitMessage: Schema.String,
		signoff: Schema.optionalKey(Schema.Boolean),
	}),
]);
export type Trigger = typeof Trigger.Type;

/** One scenario file. */
export const Scenario = Schema.Struct({
	name: Schema.String,
	repo: Schema.String,
	trigger: Trigger,
	phases: Schema.Struct({ checks: Phase, releasePr: Phase, publish: Phase, update: Phase }),
});
export type Scenario = typeof Scenario.Type;

/** Decodes a scenario file, rejecting unknown keys. */
export const decodeScenario: (input: unknown) => Effect.Effect<Scenario, Schema.SchemaError> =
	Schema.decodeUnknownEffect(Scenario, { onExcessProperty: "error" });
