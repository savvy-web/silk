/**
 * `savvy cloudflare` — the check before a Worker's deploy, and its local migrations.
 *
 * @internal
 */

import { Command } from "effect/cli";

import { checkCommand } from "./check.js";
import { migrateCommand } from "./migrate.js";

/* v8 ignore start -- CLI registration; each command tested via exported handler */
export const cloudflareCommand = Command.make("cloudflare").pipe(
	Command.withSubcommands([checkCommand, migrateCommand]),
	Command.withDescription("Cloudflare Workers: check a build output, apply local migrations"),
);
/* v8 ignore stop */
