/**
 * Commit types and limits, owned by `@savvy-web/silk-core` so the Worker-safe commit linter and this
 * commitlint preset read one list.
 */
export type { CommitType } from "@savvy-web/silk-core";
export {
	COMMIT_TYPES,
	COMMIT_TYPE_DEFINITIONS,
	DCO_SIGNOFF_TEXT,
	DEFAULT_BODY_MAX_LINE_LENGTH,
	TDD_SCOPE_PATTERN,
	TDD_STATES,
} from "@savvy-web/silk-core";
