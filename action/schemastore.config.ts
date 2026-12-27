/**
 * The JSON Schema publication config for Silk's five documents: the plan a
 * bot sends, what the action sends back (an event or the run result), the
 * changes document an artifact holds, the index of a packed release, and a
 * repository's `.config/silk.toml` (`SilkConfig`, from `@savvy-web/silk-core`), read by `effected schema` from `@effected/plugin`.
 *
 * @remarks
 * `pnpm schema:build` runs `effected schema build` (generate → lint → ajv
 * strict gate → drift rules → content-compared write) and `pnpm schema:check`
 * runs `effected schema check`, the identical walk with no writes, which fails whenever
 * a build would write anything. The command finds this file by walking upward
 * from the working directory; relative paths resolve against THIS file's
 * directory.
 *
 * The plan contract's schemas and identities come from `@savvy-web/sdk/plan`;
 * Silk generates and hosts their documents. Each entry is keyed by, and
 * `hosted` by, the SAME identity the payload stamps into its `$schema`: `$id`,
 * the write path (`schemas/<version>/<name>.json`) and every URL derive from it.
 * The config composes no layers; the command supplies the engine and the
 * platform.
 *
 * Every entry sets `drift: "open"`, until the action's public announcement. The action is in a soft launch and the
 * contract is not versioned yet: every document stays at label `6.0` and a change regenerates it in place, contract
 * changes included. Without the key the default `"semantic"` rules would refuse such a change and name a label to
 * bump to. At the announcement the key is removed from every entry, so a published label never changes its contract
 * again, and the contract's identities start to gain labels and its `PLAN_VERSION` to move. See
 * `docs/04-contract.md`.
 *
 * `name` is the config's own identity (the base name of its catalog slice).
 *
 * Objects are emitted closed (`additionalProperties: false`) by default: a
 * payload is exactly what its class encodes.
 *
 * @module schemastore.config
 */

import { HostedSchema, defineConfig } from "@effected/schemastore";
import type { ContractIdentity } from "@savvy-web/sdk/plan";
import {
	ActionIdentity,
	ActionPayload,
	ChangesDocument,
	ChangesIdentity,
	PackagesDocument,
	PackagesIdentity,
	Plan,
	PlanIdentity,
} from "@savvy-web/sdk/plan";
import { SilkConfig } from "@savvy-web/silk-core";

/**
 * Where a document is hosted: raw in the `savvy-web/silk` repository under `schemas/<label>/<name>.json`, the version
 * directory alone naming the label. The contract's identities are plain values, and a test holds each `$id` of theirs
 * to the one this gives.
 */
const hosted = ({ name, label }: Pick<ContractIdentity, "name" | "label">): HostedSchema =>
	HostedSchema.github({
		repo: "savvy-web/silk",
		path: "schemas",
		name,
		versions: [label],
		appendVersion: false,
	});

/** `.config/silk.toml` is Silk's own file and no part of the contract, so its identity is declared here. */
const ConfigIdentity = { name: "config", label: "6.0" } as const;

export default defineConfig({
	name: "silk",
	outputDir: "../schemas",
	schemas: {
		[PlanIdentity.name]: { schema: Plan, hosted: hosted(PlanIdentity), drift: "open" },
		[ActionIdentity.name]: { schema: ActionPayload, hosted: hosted(ActionIdentity), drift: "open" },
		[ChangesIdentity.name]: { schema: ChangesDocument, hosted: hosted(ChangesIdentity), drift: "open" },
		[PackagesIdentity.name]: { schema: PackagesDocument, hosted: hosted(PackagesIdentity), drift: "open" },
		[ConfigIdentity.name]: { schema: SilkConfig, hosted: hosted(ConfigIdentity), drift: "open" },
	},
});
