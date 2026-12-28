/**
 * What the `savvy init` steps share around `@savvy-web/sdk/renovate`: the file modes, the refused config path and the
 * failure that names every file a step could not handle.
 *
 * @packageDocumentation
 */

import type { FileOutcome } from "@savvy-web/sdk/renovate";
import { Effect, FileSystem, Path } from "effect";
import { CommandError } from "./command-error.js";

/** Executable file permission mode. */
const EXECUTABLE_MODE = 0o755;

/** Make a hook executable. The SDK never changes a file's mode. */
export const makeExecutable = (
	root: string,
	relative: string,
): Effect.Effect<void, CommandError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		yield* fs.chmod(path.join(root, relative), EXECUTABLE_MODE).pipe(
			Effect.mapError((cause) =>
				CommandError.from(cause, {
					message: `could not make ${relative} executable`,
					hint: `Check that you own ${relative}, then re-run the init.`,
				}),
			),
		);
	});

/** The failure for a `--config` path given as absolute. */
export const absoluteConfigError = (config: string): CommandError =>
	new CommandError({
		message: "Config path must be relative to repository root, not absolute",
		detail: [`got ${config}`],
		hint: "Pass the config path relative to the repository root, e.g. lib/configs/<name>.config.ts.",
	});

/** A hook a step wrote or found, with what happened to each of its sections. */
export type SyncedHook = Extract<FileOutcome, { readonly sections: unknown }>;

/** An outcome that says a file could not be handled. */
export type FailedOutcome = Extract<FileOutcome, { readonly _tag: "Failed" }>;

/** Fail with every file a step could not handle; succeed when there is none. */
export const failOnUnhandled = (
	step: string,
	failed: ReadonlyArray<FailedOutcome>,
): Effect.Effect<void, CommandError> =>
	failed.length === 0
		? Effect.void
		: Effect.fail(
				new CommandError({
					message: `${step} init could not finish ${failed.length} file(s)`,
					detail: failed.map(({ path, reason }) => `${path}: ${reason}`),
					hint: 'Fix the files named above, then re-run "savvy init".',
				}),
			);

/** The line for a hook whose sections are worth naming, with what happened to each, in order. */
export const sectionsLine = (hook: SyncedHook, force: boolean): string =>
	`${force ? "Replaced" : "Synced"} ${hook.path} (${hook.sections.map(({ state }) => state).join(", ")})`;
