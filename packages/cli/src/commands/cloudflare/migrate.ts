/**
 * `savvy cloudflare migrate <app>` — applies an app's D1 migrations to its simulated local databases, before
 * `cf dev`. Run from the app's directory, as its `predev` script.
 *
 * @internal
 */

import { applyLocalMigrations, quoted } from "@savvy-web/silk-engine/cloudflare";
import { Effect, Path } from "effect";
import { Argument, Command } from "effect/cli";
import { CommandError } from "../../internal/command-error.js";
import { Report } from "../../internal/report.js";

/** Migrate handler; exported for tests. */
export const runCloudflareMigrate = (app: string) =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const applied = yield* applyLocalMigrations({
			app,
			directory: path.resolve("."),
			onApply: (binding, database) =>
				Report.print([Report.line(`${quoted(app)}: applying ${binding}'s migrations to ${database}`)]),
		}).pipe(
			Effect.catchTag("MigrationError", (error) =>
				Effect.fail(
					new CommandError({
						message: `could not apply ${quoted(app)}'s local migrations`,
						detail: [error.message],
						// A failure of cf says nothing about where this was run from.
						...(error.aboutDirectory ? { hint: "run this from the app's directory, where its migrations/ is" } : {}),
						cause: error,
					}),
				),
			),
		);
		if (applied.length === 0) yield* Report.print([Report.line(`${quoted(app)}: no migrations to apply`)]);
	});

/* v8 ignore start -- CLI registration; handler tested via runCloudflareMigrate */
export const migrateCommand = Command.make(
	"migrate",
	{ app: Argument.String("app").pipe(Argument.withDescription("The app's directory name under apps/")) },
	({ app }) => runCloudflareMigrate(app),
).pipe(Command.withDescription("Apply an app's D1 migrations to its local databases; run from the app's directory"));
/* v8 ignore stop */
