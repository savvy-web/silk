// signing-flag-conflict rule — denies when the command explicitly opts out
// of signing while the project is configured to require signing.
import { Effect } from "effect";
import type { ParsedCommit } from "../parse-bash-command.js";
import type { Rule } from "./types.js";

/**
 * The input of the signing-flag-conflict rule: the parsed command flags.
 *
 * @public
 */
export interface SigningFlagInput {
	flags: ParsedCommit["flags"];
}

/**
 * The context of the signing-flag-conflict rule: whether commits are signed automatically.
 *
 * @public
 */
export interface SigningFlagCtx {
	autoSignEnabled: boolean;
}

/**
 * Denies a command that opts out of signing while the repository signs commits automatically.
 *
 * @public
 */
export const signingFlagConflictRule: Rule<SigningFlagInput, SigningFlagCtx> = {
	id: "signing-flag-conflict",
	severity: "deny",
	check: (input, ctx) =>
		Effect.sync(() => {
			if (input.flags.sign !== "force-off") return null;
			if (!ctx.autoSignEnabled) return null;
			return {
				ruleId: "signing-flag-conflict",
				severity: "deny" as const,
				message:
					"Command uses --no-gpg-sign while commit.gpgsign=true is configured. Either remove --no-gpg-sign, or update git config commit.gpgsign first if you intend to leave signing off.",
			};
		}),
};
