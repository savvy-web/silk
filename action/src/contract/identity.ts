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
 * Not the hosted document label: the documents are labelled by the Silk
 * release (`6.0`); this is the two-part version a bot and an action negotiate
 * over HTTP, and it moves only when the plan contract does.
 */
export const PLAN_VERSION = "1.2";

/**
 * The hosted documents' shared shape: hosted raw in the `savvy-web/silk` repository under
 * `schemas/<version>/<name>.json`, the version directory alone naming the
 * release (`appendVersion: false`). The label is the `major.minor` of the Silk
 * release that last changed the document, so an unchanged document keeps its
 * label. `versions` lists every label the document has had, oldest first; the
 * last is current.
 */
const silkSchema = (name: string, versions: ReadonlyArray<string>): HostedSchema =>
	HostedSchema.github({
		repo: "savvy-web/silk",
		path: "schemas",
		name,
		versions,
		appendVersion: false,
	});

/** The labels of the plan and action documents, which move together. */
const PLAN_LABELS: ReadonlyArray<string> = ["6.0", "6.1", "6.2"];

/** The hosted JSON Schema of a plan. */
export const PlanIdentity: HostedSchema = silkSchema("plan", PLAN_LABELS);

/**
 * The `$schema` of every plan this build reads, oldest first.
 *
 * @remarks
 * The bot may answer with any plan at or below {@link PLAN_VERSION}, so every
 * listed label is accepted, not the current one alone.
 */
export const PLAN_SCHEMA_IDS: ReadonlyArray<string> = PLAN_LABELS.map((label) => PlanIdentity.idFor(label));

/**
 * The hosted JSON Schema of what the action sends the bot: an event, or the
 * run result. Both payloads stamp this one identity.
 */
export const ActionIdentity: HostedSchema = silkSchema("action", PLAN_LABELS);

/** The hosted JSON Schema of the changes document an artifact holds. It first appeared with label `6.2`. */
export const ChangesIdentity: HostedSchema = silkSchema("changes", ["6.2"]);

/** The hosted JSON Schema of a repository's `.config/silk.toml` (`SilkConfig` in `@savvy-web/silk-core`). */
export const ConfigIdentity: HostedSchema = silkSchema("config", ["6.0"]);
