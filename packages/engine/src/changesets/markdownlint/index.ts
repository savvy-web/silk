// @savvy-web/silk/changesets/markdownlint
//
// markdownlint custom rules for validating changeset file structure.
//
// Each rule is the same `@effected/markdown-lint` definition
// `ChangesetLinter` runs, exported to markdownlint through
// `MarkdownlintAdapter`, so markdownlint-cli2 and the VS Code markdownlint
// extension report the same findings, on the same lines, as
// `savvy changeset lint` and the `changeset_validate` MCP tool.
//
// Rules included:
// - `changeset-heading-hierarchy` (CSH001): Enforce h2 start, no h1, no depth skips
// - `changeset-required-sections` (CSH002): Validate section headings match known categories
// - `changeset-content-structure` (CSH003): Content quality validation
// - `changeset-uncategorized-content` (CSH004): Reject content before first h2 heading
// - `changeset-dependency-table-format` (CSH005): Validate dependency table structure
//
// See CSH001 docs: https://github.com/savvy-web/silk/blob/main/packages/engine/docs/rules/CSH001.md
// See CSH002 docs: https://github.com/savvy-web/silk/blob/main/packages/engine/docs/rules/CSH002.md
// See CSH003 docs: https://github.com/savvy-web/silk/blob/main/packages/engine/docs/rules/CSH003.md
// See CSH004 docs: https://github.com/savvy-web/silk/blob/main/packages/engine/docs/rules/CSH004.md
// See CSH005 docs: https://github.com/savvy-web/silk/blob/main/packages/engine/docs/rules/CSH005.md

import type { MarkdownlintRule } from "@effected/markdown-lint";
import { MarkdownlintAdapter } from "@effected/markdown-lint";
import * as Rules from "../lint/index.js";

/**
 * markdownlint rule `changeset-heading-hierarchy` (CSH001).
 *
 * @public
 */
export const HeadingHierarchyRule: MarkdownlintRule = MarkdownlintAdapter.rule(Rules.HeadingHierarchyRule);

/**
 * markdownlint rule `changeset-required-sections` (CSH002).
 *
 * @public
 */
export const RequiredSectionsRule: MarkdownlintRule = MarkdownlintAdapter.rule(Rules.RequiredSectionsRule);

/**
 * markdownlint rule `changeset-content-structure` (CSH003).
 *
 * @public
 */
export const ContentStructureRule: MarkdownlintRule = MarkdownlintAdapter.rule(Rules.ContentStructureRule);

/**
 * markdownlint rule `changeset-uncategorized-content` (CSH004).
 *
 * @public
 */
export const UncategorizedContentRule: MarkdownlintRule = MarkdownlintAdapter.rule(Rules.UncategorizedContentRule);

/**
 * markdownlint rule `changeset-dependency-table-format` (CSH005).
 *
 * @public
 */
export const DependencyTableFormatRule: MarkdownlintRule = MarkdownlintAdapter.rule(Rules.DependencyTableFormatRule);

/**
 * All changeset rules as an array for markdownlint-cli2 `customRules` config.
 *
 * @example
 * ```json
 * {
 *   "customRules": ["@savvy-web/silk/changesets/markdownlint"]
 * }
 * ```
 *
 * @public
 */
const SilkChangesetsRules: MarkdownlintRule[] = [
	HeadingHierarchyRule,
	RequiredSectionsRule,
	ContentStructureRule,
	UncategorizedContentRule,
	DependencyTableFormatRule,
];

export default SilkChangesetsRules;
