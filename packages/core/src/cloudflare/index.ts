/**
 * `@savvy-web/silk-core/cloudflare` — the Cloudflare Worker contract: how a Worker is named in each target, the
 * repository's contract file, the shapes of an environment's `bindings` and `hostnames` outputs, and the check on a
 * build output. No Node.
 *
 * @packageDocumentation
 */

export type { CheckInput } from "./check.js";
export { checkOutput } from "./check.js";
export { CloudflareContract, decodeContract, externalWorker, isListed } from "./contract-file.js";
export type { Provided, Target } from "./names.js";
export {
	CloudflareContractError,
	bindingName,
	checkNaming,
	isObject,
	noneProvided,
	own,
	providerOf,
	quoted,
	slug,
	workerName,
} from "./names.js";
export { addressOf, parseBindings } from "./outputs.js";
