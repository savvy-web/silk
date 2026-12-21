/**
 * The variables Turbo reads to use the plan's remote cache.
 *
 * @remarks
 * They go to the dependency install and to every operation, under an operation's own `env`, and not to a `build`
 * tool's commands. The token is a credential: the program registers it as a log mask before anything is run.
 * Nothing is written to `GITHUB_ENV`.
 *
 * @module setup/turbo
 */

import type { PlanTurboCache } from "../contract/setup.js";

/** `TURBO_API`, `TURBO_TOKEN` and `TURBO_TEAM` for the plan's Turbo access; empty when it gave none. */
export const turboEnvironment = (turbo: PlanTurboCache | undefined): Readonly<Record<string, string>> =>
	turbo === undefined ? {} : { TURBO_API: turbo.api, TURBO_TOKEN: turbo.token, TURBO_TEAM: "silk" };
