/**
 * The contract's identities: the version a plan request names, and the hosted
 * JSON Schema documents every contract payload stamps into `$schema`.
 *
 * @remarks
 * Each `HostedSchema` is read twice: the payload asserts its `$id` as
 * `$schema`, and the schema publication config hands the same value over as
 * `hosted`, so the document's `$id`, its path and the URL a payload names all
 * derive from one declaration.
 *
 * `src/contract/` imports only from `effect`, `@effected/schemastore` and
 * relative files, so the contract can move to its own package unchanged.
 *
 * @module contract/identity
 */

import { HostedSchema } from "@effected/schemastore";

/**
 * The plan contract version sent in the `silk-plan-version` header
 * (`major.minor`).
 *
 * @remarks
 * Not the hosted document label: that is {@link LABEL}. This is the two-part
 * version a bot and an action negotiate over HTTP. It stays `1.0` until the
 * public announcement (`docs/04-contract.md`, Versioning).
 */
export const PLAN_VERSION = "1.0";

/**
 * The one label of every hosted document. The contract is not versioned until
 * the public announcement: a change rewrites the documents under this label.
 */
const LABEL = "6.0";

/**
 * The hosted documents' shared shape: hosted raw in the `savvy-web/silk` repository under
 * `schemas/<version>/<name>.json`, the version directory alone naming the
 * label (`appendVersion: false`).
 */
const silkSchema = (name: string): HostedSchema =>
	HostedSchema.github({
		repo: "savvy-web/silk",
		path: "schemas",
		name,
		versions: [LABEL],
		appendVersion: false,
	});

/** The hosted JSON Schema of a plan. */
export const PlanIdentity: HostedSchema = silkSchema("plan");

/** The `$schema` of every plan this build reads: one, until the contract is versioned. */
export const PLAN_SCHEMA_IDS: ReadonlyArray<string> = [PlanIdentity.$id];

/**
 * The hosted JSON Schema of what the action sends the bot: an event, or the
 * run result. Both payloads stamp this one identity.
 */
export const ActionIdentity: HostedSchema = silkSchema("action");

/** The hosted JSON Schema of the changes document an artifact holds. */
export const ChangesIdentity: HostedSchema = silkSchema("changes");

/** The hosted JSON Schema of a repository's `.config/silk.toml` (`SilkConfig` in `@savvy-web/silk-core`). */
export const ConfigIdentity: HostedSchema = silkSchema("config");

/** The hosted JSON Schema of the index of a packed release. */
export const PackagesIdentity: HostedSchema = silkSchema("packages");
