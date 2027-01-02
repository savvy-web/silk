// Applies an app's D1 schema migrations to its simulated local databases, before `cf dev`. Each directory
// migrations/<BINDING>/ in the app's directory is applied to the local database `contract()` gives that binding. A
// deployed environment's migrations are applied by the deploy workflow, never from here.

import { bindingName, quoted } from "@savvy-web/silk-core/cloudflare";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { contract } from "./contract.js";
import { findContractFile } from "./contract-path.js";

/**
 * Local migrations that could not be applied.
 *
 * @public
 */
export class MigrationError extends Schema.TaggedError<MigrationError>()("MigrationError", {
	message: Schema.String,
	/** Whether the contract file, the app's name or its directory is what failed, and not `cf`. */
	aboutDirectory: Schema.Boolean,
}) {}

/**
 * What {@link applyLocalMigrations} is asked for.
 *
 * @public
 */
export interface LocalMigrationsInput<R = never> {
	/** The app's directory name under apps/. */
	readonly app: string;
	/** The app's directory. The contract file is the nearest one at or above it. */
	readonly directory: string;
	/** Run before each binding's migrations are applied, with the local database's name. */
	readonly onApply?: ((binding: string, database: string) => Effect.Effect<void, never, R>) | undefined;
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const failed = (aboutDirectory: boolean) => (cause: unknown) =>
	new MigrationError({ message: quoted(messageOf(cause)), aboutDirectory });

/**
 * Apply each `migrations/<BINDING>/` of an app to that binding's local database, in name order, with the workspace's
 * `cf`. It stops at the first that fails. Succeeds with the bindings applied: none for an app with no migrations.
 *
 * @remarks
 * `cf` gets the caller's terminal: its output is not captured, and it stays in the caller's process group so that it
 * can ask a question there.
 *
 * @public
 */
export const applyLocalMigrations: <R = never>(
	input: LocalMigrationsInput<R>,
) => Effect.Effect<
	ReadonlyArray<string>,
	MigrationError,
	ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | R
> = Effect.fn("Cloudflare.applyLocalMigrations")(function* <R>({ app, directory, onApply }: LocalMigrationsInput<R>) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

	// Before the directory is looked at, so a name no app may have is refused whether or not it has migrations.
	// Local development reads nothing of the environment.
	const local = yield* Effect.try({
		try: () => contract({ app, mode: undefined, environment: {}, file: findContractFile(directory) }),
		// A refusal's message is already quoted where it repeats a name or a file.
		catch: (cause) => new MigrationError({ message: messageOf(cause), aboutDirectory: true }),
	});

	const migrations = path.join(directory, "migrations");
	const entries = yield* fs.exists(migrations).pipe(
		Effect.flatMap((exists) => (exists ? fs.readDirectory(migrations) : Effect.succeed([]))),
		Effect.mapError(failed(true)),
	);
	const bindings = entries.filter((entry) => bindingName.test(entry)).sort();

	for (const binding of bindings) {
		const database = local.d1(binding, { required: true });
		if (onApply) yield* onApply(binding, database.name);
		const command = ChildProcess.make(
			"pnpm",
			[
				"exec",
				"cf",
				"d1",
				"migrations",
				"apply",
				String(database.id),
				"--local",
				"--dir",
				path.join("migrations", binding),
				"--quiet",
			],
			{ cwd: directory, stdin: "inherit", stdout: "inherit", stderr: "inherit", detached: false },
		);
		const code = yield* spawner.exitCode(command).pipe(Effect.mapError(failed(false)));
		if (code !== 0) {
			return yield* new MigrationError({
				message: `${binding}'s migrations failed: cf exited ${code}`,
				aboutDirectory: false,
			});
		}
	}
	return bindings;
});
