// Branch and inferred-ticket detection.
//
// Branch lookup runs through `@effected/git`'s `currentBranch` (Option-shaped:
// a detached `HEAD` is `Option.none`, not the literal string `"HEAD"`). Any
// git failure degrades to the `{ branch: null }` fallback, preserving the
// never-fails contract of the v3 implementation.
import { Git } from "@effected/git";
import { Effect, Option } from "effect";

/**
 * The current branch and the ticket number its name encodes, when it encodes one.
 *
 * @public
 */
export interface BranchInfo {
	branch: string | null;
	inferredTicketId: number | null;
}

const TICKET_RE = /^[a-z]+\/(\d+)[-/_]/;

/**
 * Read the ticket number out of a branch name shaped like `type/123-slug`, or `null` when it has none.
 *
 * @internal
 */
export function inferTicketId(branch: string): number | null {
	const m = branch.match(TICKET_RE);
	return m ? Number(m[1]) : null;
}

/**
 * Read the current branch and its inferred ticket id; any git failure degrades to `{ branch: null, inferredTicketId: null }`.
 *
 * @public
 */
export function readBranchInfo(): Effect.Effect<BranchInfo, never, Git> {
	return Effect.gen(function* () {
		const git = yield* Git;
		const branchOption = yield* git.currentBranch(process.cwd());
		const branch = Option.getOrNull(branchOption);
		return { branch, inferredTicketId: branch === null ? null : inferTicketId(branch) };
	}).pipe(Effect.orElseSucceed((): BranchInfo => ({ branch: null, inferredTicketId: null })));
}
