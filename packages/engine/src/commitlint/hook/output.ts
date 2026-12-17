// Helpers that build the JSON output the bash hooks pass through to Claude.

/**
 * The JSON object a hook prints for Claude to read, or `null` for no output.
 *
 * @public
 */
export type HookOutput = Record<string, unknown> | null;

/**
 * Build the `PreToolUse` output that allows the tool call, with the reason Claude is shown.
 *
 * @public
 */
export function preToolUseAllow(reason: string): HookOutput {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "allow",
			permissionDecisionReason: reason,
		},
	};
}

/**
 * Build the `PreToolUse` output that denies the tool call, with the reason Claude is shown.
 *
 * @public
 */
export function preToolUseDeny(reason: string): HookOutput {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: reason,
		},
	};
}

/**
 * Build the `PreToolUse` output that lets the tool call proceed with advice added to Claude's context.
 *
 * @public
 */
export function preToolUseAdvise(message: string): HookOutput {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			additionalContext: message,
		},
	};
}

/**
 * Build the `PreToolUse` output that says nothing (`null`).
 *
 * @public
 */
export function preToolUseSilent(): HookOutput {
	return null;
}

/**
 * Build the `SessionStart` output that adds a message to Claude's context.
 *
 * @public
 */
export function sessionStartContext(message: string): HookOutput {
	return {
		hookSpecificOutput: {
			hookEventName: "SessionStart",
			additionalContext: message,
		},
	};
}

/**
 * Build the `PostToolUse` output that adds advice to Claude's context.
 *
 * @public
 */
export function postToolUseAdvise(message: string): HookOutput {
	return {
		hookSpecificOutput: {
			hookEventName: "PostToolUse",
			additionalContext: message,
		},
	};
}
