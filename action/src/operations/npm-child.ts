/**
 * The kit's `PackagePublish`, run by the npm the plan pins and by nothing the runner or the repository configured.
 *
 * @remarks
 * The kit's `NpmExecutor` takes the `npm` on `PATH` (or fetches one through a launcher) and has no way to give it a
 * path, an environment or a working directory, so the spawner it is built over is decorated here: the pinned npm's
 * directory and then the runtimes' go in front of `PATH`; npm runs in an empty directory, so no `package.json`
 * (`devEngines`) or `.npmrc` of the repository is read; its user and global configuration are two empty files (npm
 * refuses one file for both); every `npm_config_*` variable of the job is dropped; and its cache is a directory of
 * the run's own. The rest of the environment is a plan command's (`child-env.ts`): without the action's inputs,
 * state and credentials, and with throwaway runner files. A publish gets two of them back, the id-token request
 * variables, which npm needs for trusted publishing and provenance; a pack does not.
 *
 * @module operations/npm-child
 */

import { LocalExec } from "@effected/commands";
import { PackagePublish } from "@effected/npm";
import { Effect, FileSystem, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { isolatedChild, platformOf } from "./child-env.js";

/** Where the pinned npm is and what it starts from. */
export interface PinnedNpm {
	/** The runner's temp directory, where npm's empty directory, configuration and cache are made. */
	readonly tempDirectory: string;
	/** The action's whole environment. */
	readonly environment: Readonly<Record<string, string>>;
	/** `RUNNER_OS`. */
	readonly os: string;
	/** The pinned npm's directory, then whatever its shim needs: the runtimes'. */
	readonly pathPrepends: ReadonlyArray<string>;
	/** Whether npm gets the id-token request variables: for a publish, never for a pack. */
	readonly trustedPublishing?: boolean;
	/** What npm's user configuration holds, for a test that publishes to its own registry. Empty otherwise. */
	readonly npmrc?: string;
}

/** What npm asks the runner for an id token with. */
const IDENTITY_VARIABLES = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"] as const;

/**
 * The publish service over the pinned npm, and the path of that npm's user configuration, which holds `npmrc` or
 * nothing. What it makes on disk is removed when the enclosing scope closes.
 *
 * @remarks
 * `pack` runs in the empty directory and not in the directory it is given, so a caller names the package to the
 * executor (`NpmExecutor.ambient.withExtraArgs([directory, "--pack-destination", out])`) and gives `pack` the `out`
 * directory, where the kit then reads the tarball.
 */
export const pinnedPublish = (npm: PinnedNpm) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const root = yield* fs.makeTempDirectoryScoped({ directory: npm.tempDirectory, prefix: "silk-npm-" });
		const cwd = `${root}/cwd`;
		yield* fs.makeDirectory(cwd);
		const userconfig = `${root}/userconfig`;
		const globalconfig = `${root}/globalconfig`;
		yield* fs.writeFileString(userconfig, npm.npmrc ?? "");
		yield* fs.writeFileString(globalconfig, "");
		const { options } = yield* isolatedChild(root, {
			base: Object.fromEntries(Object.entries(npm.environment).filter(([name]) => !/^npm_config_/iu.test(name))),
			platform: platformOf(npm.os),
			extra: {
				npm_config_userconfig: userconfig,
				npm_config_globalconfig: globalconfig,
				npm_config_cache: `${root}/cache`,
				npm_config_update_notifier: "false",
				...Object.fromEntries(
					(npm.trustedPublishing === true ? IDENTITY_VARIABLES : []).flatMap((name) => {
						const value = npm.environment[name];
						return value === undefined ? [] : [[name, value]];
					}),
				),
			},
			pathPrepends: npm.pathPrepends,
			cwd,
		});
		const pinned = ChildProcessSpawner.make((command) =>
			command._tag === "StandardCommand"
				? spawner.spawn(
						ChildProcess.make(command.command, command.args, {
							...command.options,
							cwd,
							env: { ...options.env, ...command.options.env },
							extendEnv: false,
							forceKillAfter: options.forceKillAfter,
						}),
					)
				: Effect.die(new Error("npm is never run in a pipeline")),
		);
		const publish = yield* PackagePublish.pipe(
			Effect.provide(
				PackagePublish.layer.pipe(
					Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, pinned)),
					Layer.provide(LocalExec.layerNone),
				),
			),
		);
		return { publish, userconfig };
	});
