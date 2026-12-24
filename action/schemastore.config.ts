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
 * Each entry is keyed by, and `hosted` by, the SAME `HostedSchema` the payload
 * stamps into its `$schema` — `$id`, the write path
 * (`schemas/<version>/<name>.json`) and every URL derive from it,
 * so nothing here is spelled by hand and nothing can disagree with `src`.
 * The config composes no layers; the command supplies the engine and the
 * platform.
 *
 * Every entry sets `drift: "open"`, until the action's public announcement. The action is in a soft launch and the
 * contract is not versioned yet: every document stays at label `6.0` and a change regenerates it in place, contract
 * changes included. Without the key the default `"semantic"` rules would refuse such a change and name a label to
 * bump to. At the announcement the key is removed from every entry, so a published label never changes its contract
 * again, and `src/contract/identity.ts` starts to gain labels and to move `PLAN_VERSION`. See
 * `docs/04-contract.md`.
 *
 * `name` is the config's own identity (the base name of its catalog slice).
 *
 * Objects are emitted closed (`additionalProperties: false`) by default: a
 * payload is exactly what its class encodes.
 *
 * @module schemastore.config
 */

import { defineConfig } from "@effected/schemastore";
import { SilkConfig } from "@savvy-web/silk-core";
import { Schema } from "effect";
import { ChangesDocument } from "./src/contract/changes.js";
import { EventEnvelope } from "./src/contract/event.js";
import {
	ActionIdentity,
	ChangesIdentity,
	ConfigIdentity,
	PackagesIdentity,
	PlanIdentity,
} from "./src/contract/identity.js";
import { PackagesDocument } from "./src/contract/packages.js";
import { Plan } from "./src/contract/plan.js";
import { RunResult } from "./src/contract/result.js";

/** What the action sends the bot: an event, or the run result. One document validates both. */
const ActionPayload = Schema.Union([EventEnvelope, RunResult]).annotate({
	title: "Silk action payload",
	description: "What the silk action sends the bot: an event while a plan runs, or the run result.",
});

export default defineConfig({
	name: "silk",
	outputDir: "../schemas",
	schemas: {
		[PlanIdentity.name]: { schema: Plan, hosted: PlanIdentity, drift: "open" },
		[ActionIdentity.name]: { schema: ActionPayload, hosted: ActionIdentity, drift: "open" },
		[ChangesIdentity.name]: { schema: ChangesDocument, hosted: ChangesIdentity, drift: "open" },
		[PackagesIdentity.name]: { schema: PackagesDocument, hosted: PackagesIdentity, drift: "open" },
		[ConfigIdentity.name]: { schema: SilkConfig, hosted: ConfigIdentity, drift: "open" },
	},
});
