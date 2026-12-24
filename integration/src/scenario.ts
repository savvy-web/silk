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

/**
 * A release phase the runner judges. It takes no expectation: what a release pull request must be follows from the
 * commits the runner made.
 */
const ReleasePhase = Schema.TaggedStruct("active", { deadlineSeconds: Schema.optionalKey(DeadlineSeconds) });

/** A phase after the checks: the forms of {@link Phase}, or a release phase. */
export const LaterPhase = Schema.Union([...Phase.members, ReleasePhase]);
export type LaterPhase = typeof LaterPhase.Type;

/** How a run starts: by opening a pull request, or by committing changesets to `main`. */
export const Trigger = Schema.Union([
	Schema.TaggedStruct("open-pr", {
		title: Schema.String,
		commitMessage: Schema.String,
		signoff: Schema.optionalKey(Schema.Boolean),
	}),
	/**
	 * The release scenario. `commitMessage` adds the changesets of `files/`, `againMessage` those of
	 * `files-again/`, and `removeMessage` removes them all. Every commit is signed off.
	 */
	Schema.TaggedStruct("push-main", {
		commitMessage: Schema.String,
		againMessage: Schema.String,
		removeMessage: Schema.String,
	}),
]);
export type Trigger = typeof Trigger.Type;

const ScenarioFields = Schema.Struct({
	name: Schema.String,
	repo: Schema.String,
	trigger: Trigger,
	phases: Schema.Struct({
		checks: Phase,
		releasePr: LaterPhase,
		publish: LaterPhase,
		update: LaterPhase,
		/** The close of the release pull request, after the changesets are removed. */
		close: Schema.optionalKey(LaterPhase),
	}),
});

const isReleasePhase = (phase: LaterPhase): boolean =>
	phase._tag === "active" && !("expect" in phase) && !("again" in phase);

/** What the trigger cannot drive about the phases, or nothing. */
const wrongPhases = ({ trigger, phases }: typeof ScenarioFields.Type): string | undefined => {
	if (trigger._tag === "open-pr") {
		if (phases.close !== undefined) return "the open-pr trigger has no close phase";
		const release = [phases.releasePr, phases.publish, phases.update].some(isReleasePhase);
		return release ? "the open-pr trigger drives no release phase" : undefined;
	}
	const { checks, releasePr, publish, update, close } = phases;
	if (checks._tag !== "active" || !("expect" in checks) || checks.again !== undefined) {
		return "the push-main trigger needs an active checks phase with expect and no again";
	}
	if (![releasePr, update, close ?? update].every(isReleasePhase)) {
		return "the push-main trigger needs releasePr, update and any close active, with no expectation";
	}
	return publish._tag === "pending" ? undefined : "the push-main trigger cannot drive publish yet";
};

/** One scenario file. */
export const Scenario = ScenarioFields.check(Schema.makeFilter(wrongPhases));
export type Scenario = typeof Scenario.Type;

/** Decodes a scenario file, rejecting unknown keys. */
export const decodeScenario: (input: unknown) => Effect.Effect<Scenario, Schema.SchemaError> =
	Schema.decodeUnknownEffect(Scenario, { onExcessProperty: "error" });
