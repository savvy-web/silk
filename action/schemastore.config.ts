/**
 * The JSON Schema publication config for Silk's three documents: the plan a
 * bot sends, what the action sends back (an event or the run result), and a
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
 * **`drift: "open"` — drop it at the first real release.** Under the open
 * rules a schema regenerates IN PLACE through any change, contract included,
 * which is right while no consumer has fetched the identity yet. The day a
 * consumer pins a document, delete the `drift` key so the entry falls back to
 * the default `"semantic"` rules: from then a contract change at the current
 * label is DRIFT, and the command refuses every write (exit 1) and names the
 * label to bump to. The response is to append that label to the identity's
 * `versions` in `src/contract/identity.ts` — the previous label becomes a
 * frozen file the command verifies on every run but never regenerates. Never
 * `--force` a schema consumers pin. See `docs/04-contract.md`.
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
import { EventEnvelope } from "./src/contract/event.js";
import { ActionIdentity, ConfigIdentity, PlanIdentity } from "./src/contract/identity.js";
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
		[ConfigIdentity.name]: { schema: SilkConfig, hosted: ConfigIdentity, drift: "open" },
	},
});
