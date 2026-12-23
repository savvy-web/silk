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

const CheckNames = Schema.NonEmptyArray(Schema.String);

/** What a commit pushed while the one before it was still running must observe. */
export const FollowingExpectation = Schema.Struct({
	...Expectation.fields,
	/** Checks whose details URL must name the Actions run the same check named on the first commit, at the push. */
	sameRun: Schema.optionalKey(CheckNames),
});
export type FollowingExpectation = typeof FollowingExpectation.Type;

/** How long to wait for the bot, for each commit. */
const DeadlineSeconds = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * A phase the runner judges, or one the bot does not handle yet. A judged phase takes one of two forms: the first
 * commit is judged by `expect`, or `again.whileRunning` pushes over it while it runs, and then it takes no `expect`.
 */
export const Phase = Schema.Union([
	Schema.TaggedStruct("active", {
		expect: Expectation,
		deadlineSeconds: Schema.optionalKey(DeadlineSeconds),
		/** A second commit, pushed once the first passes, and what its checks must show. Its files are `files-again/`. */
		again: Schema.optionalKey(Schema.Struct({ commitMessage: Schema.String, expect: Expectation })),
	}),
	Schema.TaggedStruct("active", {
		deadlineSeconds: Schema.optionalKey(DeadlineSeconds),
		/** A second commit, pushed once every check in `whileRunning` is in progress on the first. */
		again: Schema.Struct({
			commitMessage: Schema.String,
			whileRunning: CheckNames,
			expect: FollowingExpectation,
		}),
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
