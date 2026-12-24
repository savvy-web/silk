/**
 * `@savvy-web/silk-core` — the platform-free domain core of the Silk Suite.
 *
 * @remarks
 * Layer 1 of the Silk package graph: schemas, tagged errors, and the PR-body
 * contract, with no `node:*`, `@effect/platform*`, or `process` access. Every
 * service that needs a filesystem, a clock, or a subprocess lives one layer up
 * in `@savvy-web/silk-engine`, which re-exports this package's surface under
 * the same names. Versioning and tag classification are `@effected/workspaces`
 * value classes, imported from the kit directly rather than re-exported here.
 *
 * @packageDocumentation
 */

// ── Commit messages ──
export type { CommitType, CommitTypeDefinition } from "./commit/CommitTypes.js";
export {
	COMMIT_TYPES,
	COMMIT_TYPE_DEFINITIONS,
	DCO_SIGNOFF_TEXT,
	DEFAULT_BODY_MAX_LINE_LENGTH,
	TDD_SCOPE_PATTERN,
	TDD_STATES,
} from "./commit/CommitTypes.js";
export type { SilkCommitRulesOptions } from "./commit/SilkCommitRules.js";
export { SilkCommitRules } from "./commit/SilkCommitRules.js";

// Config: .config/silk.toml
export { SilkCommitConfig, SilkConfig, decodeSilkConfig } from "./config/SilkConfig.js";
// ── Errors ─────────────────────────────────────────────────────
export { BiomeSyncError, BiomeSyncErrorCode } from "./errors/BiomeSyncError.js";
export { ChangesetConfigError } from "./errors/ChangesetConfigError.js";
export { ConfigNotFoundError } from "./errors/ConfigNotFoundError.js";
export { PublishTargetBindingError } from "./errors/PublishTargetBindingError.js";
export { ReleaseChannelError } from "./errors/ReleaseChannelError.js";
export { WorkspaceAnalysisError } from "./errors/WorkspaceAnalysisError.js";
/**
 * The shared PR-body contract: the frozen `silk-release` marker grammar,
 * managed-region carry-through, and the two closing-reference spellings —
 * extracted from `silk-release-action` so independent writers agree on one
 * implementation (savvy-web/systems#419).
 *
 * @public
 */
export * as PrBody from "./pr-body/index.js";
// ── Publishing: which packages are published, and where ──
export type { ReleaseChannel, TargetBinding, TargetGroupBinding } from "./release/Publishing.js";
export {
	TargetsBinding,
	decodeTargetsBinding,
	isPrerelease,
	isPublished,
	isTargetsMap,
	prereleaseOf,
	provenanceForRegistry,
	receivesRelease,
	releaseChannelOf,
} from "./release/Publishing.js";
// ── Schemas ────────────────────────────────────────────────────
export { BiomeSyncOptions, BiomeSyncResult } from "./schemas/BiomeConfig.js";
export { ConfigDiscoveryOptions, ConfigLocation, ConfigSource } from "./schemas/ConfigDiscoverySchemas.js";
export type { SavvyInstallHook } from "./schemas/SavvyInstallSection.js";
export {
	LIFECYCLE_SCRIPTS_CONFIG_KEY,
	SavvyInstallSection,
	publishesBuiltLinkDirectory,
	savvyInstallBlock,
	savvyInstallDeps,
} from "./schemas/SavvyInstallSection.js";
export { SavvyOkfSection, savvyOkfBlock, savvyOkfSync } from "./schemas/SavvyOkfSection.js";
export {
	SavvyBaseSection,
	SavvyHooksSection,
	SavvyToolchainSection,
	savvyBasePreamble,
	savvyHooksHygiene,
	savvyToolSection,
	savvyToolchainCheck,
} from "./schemas/SavvySections.js";
export { ChangesetConfigFile, SilkChangesetConfigFile } from "./schemas/VersioningSchemas.js";
// ── Workspace analysis (Worker-safe over @effected/workspaces/schema) ──
export { AnalyzedWorkspace, SilkPublishConfig, WorkspaceAnalysis } from "./schemas/WorkspaceAnalysisSchemas.js";
// ── Templates (formerly @savvy-web/templates) ──
export type { BiomeOptionsType } from "./templates/biome/index.js";
export { BiomeOptions, createBiome } from "./templates/biome/index.js";
export type { ChangesetOptionsType } from "./templates/changeset/index.js";
export { ChangesetOptions, createChangeset } from "./templates/changeset/index.js";
export type { GitignoreOptionsType } from "./templates/gitignore/index.js";
export { GitignoreOptions, createGitignore } from "./templates/gitignore/index.js";
export type { PackageJsonOptionsType } from "./templates/package-json/index.js";
export { PackageJsonOptions, createPackageJson } from "./templates/package-json/index.js";
export type { PnpmWorkspaceOptionsType } from "./templates/pnpm/index.js";
export { PnpmWorkspaceOptions, createPnpmWorkspace } from "./templates/pnpm/index.js";
export type { ReadmeOptionsType } from "./templates/readme/index.js";
export { ReadmeOptions, createReadme } from "./templates/readme/index.js";
export type { TsConfigOptionsType } from "./templates/tsconfig/index.js";
export { TsConfigOptions, createTsConfig } from "./templates/tsconfig/index.js";
export type { TurboRootOptionsType, TurboWorkspaceOptionsType } from "./templates/turbo/index.js";
export {
	TurboRootOptions,
	TurboWorkspaceOptions,
	createTurboRoot,
	createTurboWorkspace,
} from "./templates/turbo/index.js";
export type { Template, TemplateEntry, UpdateTemplate } from "./templates/types.js";
export type { VsCodeOptionsType } from "./templates/vscode/index.js";
export { VsCodeOptions, createVsCode } from "./templates/vscode/index.js";
export type { WorkspaceOptionsType } from "./templates/workspace/index.js";
export { WorkspaceOptions, createWorkspace } from "./templates/workspace/index.js";
// ── Utilities ──────────────────────────────────────────────────
export { trimTrailingSlashes } from "./utils/TrailingSlash.js";
