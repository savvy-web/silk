/**
 * `@savvy-web/silk-engine/cloudflare` — what a Cloudflare app's config and the Cloudflare commands need: the
 * `contract()` helper, the readers of the repository's contract file and of a build output, and the local migrations.
 * Apart from the root entry point, so a config does not load the whole engine. The parts of silk-core's contract a
 * command needs are re-exported, so a front end takes them from here.
 *
 * @packageDocumentation
 */

export type { Target } from "@savvy-web/silk-core/cloudflare";
export { CloudflareContractError, checkOutput, quoted, slug } from "@savvy-web/silk-core/cloudflare";
export type { Contract, ContractInput } from "./contract.js";
export { contract } from "./contract.js";
export { findContractFile, readContract } from "./contract-path.js";
export type { LocalMigrationsInput } from "./migrations.js";
export { MigrationError, applyLocalMigrations } from "./migrations.js";
export type { BuildOutput } from "./read-output.js";
export { readJson, readOutput } from "./read-output.js";
