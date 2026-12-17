// Shared types for the rule pipeline.
import type { Effect } from "effect";

/**
 * How seriously a rule hit is taken: `deny` blocks the command, `advise` only comments.
 *
 * @public
 */
export type RuleSeverity = "deny" | "advise";

/**
 * One finding a rule reports: the rule that fired, its severity and the message Claude is shown.
 *
 * @public
 */
export interface RuleHit {
	ruleId: string;
	severity: RuleSeverity;
	message: string;
}

/**
 * A check over some input and context that yields a `RuleHit` or `null`.
 *
 * @public
 */
export interface Rule<Input, Ctx, E = never, R = never> {
	id: string;
	severity: RuleSeverity;
	check: (input: Input, ctx: Ctx) => Effect.Effect<RuleHit | null, E, R>;
}

/**
 * Split rule hits into the ones that deny and the ones that only advise.
 *
 * @public
 */
export function partitionHits(hits: ReadonlyArray<RuleHit>): {
	deny: RuleHit[];
	advise: RuleHit[];
} {
	const deny: RuleHit[] = [];
	const advise: RuleHit[] = [];
	for (const hit of hits) {
		if (hit.severity === "deny") deny.push(hit);
		else advise.push(hit);
	}
	return { deny, advise };
}
