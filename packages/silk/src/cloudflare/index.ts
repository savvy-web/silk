/**
 * `@savvy-web/silk/cloudflare` — what an app's `cloudflare.config.ts` imports: {@link contract}, which takes the
 * Worker's name and resources from the repository's `cloudflare.contract.jsonc` and the environment's outputs.
 *
 * @remarks
 * Re-exports the engine's helper and imports none of the Cloudflare tools, which are optional peers of silk: a
 * repository with Workers takes them from `catalog:cloudflare`.
 *
 * @example
 * ```ts
 * import { contract } from "@savvy-web/silk/cloudflare";
 *
 * const app = contract({ app: "orders", mode: ctx.mode });
 * ```
 *
 * @packageDocumentation
 */

export type { Contract, ContractInput } from "@savvy-web/silk-engine/cloudflare";
export { contract } from "@savvy-web/silk-engine/cloudflare";
