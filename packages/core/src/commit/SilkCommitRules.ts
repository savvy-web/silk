import type { CommitMessage, CommitReport, CommitRule, CommitRuleReport } from "@effected/git/commit";
import { CommitRules } from "@effected/git/commit";
import { COMMIT_TYPES, DEFAULT_BODY_MAX_LINE_LENGTH, TDD_SCOPE_PATTERN } from "./CommitTypes.js";

/**
 * Options for {@link SilkCommitRules.ruleset} and {@link SilkCommitRules.lint}.
 *
 * @public
 */
export interface SilkCommitRulesOptions {
	/** Require a `Signed-off-by` trailer (the DCO). Default `false`; the caller decides, from config or a DCO file. */
	readonly dco?: boolean | undefined;
	/** The allowed scopes. When non-empty, `silk/scope-enum` replaces `silk/tdd-scope` and covers tdd scopes too. */
	readonly scopes?: ReadonlyArray<string> | undefined;
	/** Ban markdown in the subject and the body. Default `true`. */
	readonly noMarkdown?: boolean | undefined;
	/** Ban lists in the body, so it reads as prose. Default `false`. */
	readonly proseOnly?: boolean | undefined;
	/** The longest body line, in code points. Default {@link DEFAULT_BODY_MAX_LINE_LENGTH}. */
	readonly bodyMaxLineLength?: number | undefined;
}

/** Markdown the house style forbids in a commit message, each with the label a finding names. */
const MARKDOWN: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
	["headers (#)", /^#{1,6}\s/m],
	["numbered lists (1.)", /^[\t ]*\d+\.\s/m],
	["code fences (```)", /```/],
	// Asterisk bold only: __SNAKE_CASE__ identifiers such as __PACKAGE_VERSION__ are legitimate prose.
	["bold (**text**)", /\*\*[^*]+\*\*/],
	["links ([text](url))", /\[.+?\]\(.+?\)/],
	["horizontal rules (---)", /^[-*_]{3,}$/m],
];

/** More than this many inline code spans reads as markdown; an occasional one is fine. */
const INLINE_CODE_ALLOWANCE = 2;

/** The markdown constructs found in `text`, by label. */
const markdownIn = (text: string): ReadonlyArray<string> => {
	const found = MARKDOWN.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
	const inlineCode = text.match(/`[^`]+`/g)?.length ?? 0;
	return inlineCode > INLINE_CODE_ALLOWANCE ? [...found, "excessive inline code (`code`)"] : found;
};

const bodyNoMarkdown = (): CommitRule => ({
	name: "silk/body-no-markdown",
	severity: "error",
	*check(message) {
		const body = message.body;
		const found = body === undefined ? [] : markdownIn(body.text);
		if (body !== undefined && found.length > 0)
			yield { message: `body contains markdown formatting: ${found.join(", ")}`, line: body.line };
	},
});

const subjectNoMarkdown = (): CommitRule => ({
	name: "silk/subject-no-markdown",
	severity: "error",
	*check(message) {
		const subject = message.header.subject;
		const found = subject === undefined ? [] : markdownIn(subject);
		if (found.length > 0)
			yield { message: `subject contains markdown formatting: ${found.join(", ")}`, line: message.header.line };
	},
});

const bodyProseOnly = (): CommitRule => ({
	name: "silk/body-prose-only",
	severity: "error",
	*check(message) {
		const body = message.body;
		if (body !== undefined && /^[\t ]*(?:[-*•]|\d+[.):])\s/m.test(body.text))
			yield { message: "body should be prose paragraphs, not lists", line: body.line };
	},
});

/** Why a tdd commit's scope is wrong, or nothing when it is a `<goalId>:<state>` scope. */
const tddScopeProblem = (message: CommitMessage): CommitRuleReport | undefined => {
	const scope = message.header.scope;
	if (scope === undefined)
		return { message: "tdd commits require a scope in the format <goalId>:<state>", line: message.header.line };
	return TDD_SCOPE_PATTERN.test(scope)
		? undefined
		: { message: `tdd scope must match <digits>:(spike|red|green|refactor), got: ${scope}`, line: message.header.line };
};

const tddScope = (): CommitRule => ({
	name: "silk/tdd-scope",
	severity: "error",
	*check(message) {
		const problem = message.header.type === "tdd" ? tddScopeProblem(message) : undefined;
		if (problem !== undefined) yield problem;
	},
});

const scopeEnum = (scopes: ReadonlyArray<string>): CommitRule => ({
	name: "silk/scope-enum",
	severity: "error",
	*check(message) {
		const { type, scope, line } = message.header;
		if (type === undefined) return;
		if (type === "tdd") {
			const problem = tddScopeProblem(message);
			if (problem !== undefined) yield problem;
			return;
		}
		if (scope === undefined || !scopes.includes(scope))
			yield { message: `scope must be one of: ${scopes.join(", ")}`, line };
	},
});

/**
 * The Silk commit-message house style as `@effected/git/commit` rules: the conventional baseline over the Silk commit
 * types, plus the `silk/*` rules. Pure and Worker-safe, so a hook, the CLI and the bot all run the same check.
 *
 * @public
 */
export class SilkCommitRules {
	private constructor() {}

	/** `silk/body-no-markdown`: no markdown in the body (dash bullets are allowed). */
	static bodyNoMarkdown(): CommitRule {
		return bodyNoMarkdown();
	}

	/** `silk/subject-no-markdown`: no markdown in the subject. */
	static subjectNoMarkdown(): CommitRule {
		return subjectNoMarkdown();
	}

	/** `silk/body-prose-only`: no lists in the body. */
	static bodyProseOnly(): CommitRule {
		return bodyProseOnly();
	}

	/** `silk/tdd-scope`: a tdd commit carries a `<goalId>:<state>` scope. */
	static tddScope(): CommitRule {
		return tddScope();
	}

	/** `silk/scope-enum`: the scope is one of `scopes`, or a valid tdd scope on a tdd commit. */
	static scopeEnum(scopes: ReadonlyArray<string>): CommitRule {
		return scopeEnum(scopes);
	}

	/** The full ruleset for `options`. */
	static ruleset(options: SilkCommitRulesOptions = {}): ReadonlyArray<CommitRule> {
		const scopes = [...new Set(options.scopes ?? [])].sort();
		return [
			...CommitRules.conventional({
				types: COMMIT_TYPES,
				bodyMaxLineLength: options.bodyMaxLineLength ?? DEFAULT_BODY_MAX_LINE_LENGTH,
				signedOffBy: options.dco === true,
			}),
			...(options.noMarkdown === false ? [] : [bodyNoMarkdown(), subjectNoMarkdown()]),
			...(options.proseOnly === true ? [bodyProseOnly()] : []),
			scopes.length > 0 ? scopeEnum(scopes) : tddScope(),
		];
	}

	/** Check one raw commit message against the ruleset for `options`. */
	static lint(text: string, options: SilkCommitRulesOptions = {}): CommitReport {
		return CommitRules.run(SilkCommitRules.ruleset(options), text);
	}
}
