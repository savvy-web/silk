/**
 * The pnpm and Node an update moved to, put in place, and the package manager's store across that move.
 *
 * @remarks
 * **The installers are `setup`'s**, so the new pnpm and Node are checked and cached as the plan's own are, and they go
 * first on `PATH` for everything after. The new pnpm is not optional: the install runs with pnpm told to refuse a
 * version the project's pin does not name (`setup/install.ts`), and the pin has moved. A runtime other than Node is not
 * installed: an update is pnpm's and Node's.
 *
 * **The store is restored under the old identity and saved under the new one.** `setup` restores it only for a plan
 * with an install, which a plan with an `update` has not, so the update does: {@link restoreUpdateStore} before any
 * file is edited (the key names the manager's version and the lockfile as they were checked out), and
 * {@link keepUpdateStore} after an install that succeeded, which leaves `post` the key of what the store now holds.
 * A run whose install failed or never ran calls no second one, and `post` saves nothing.
 *
 * **A Biome `setup` detected follows the update** ({@link refreshBiome}), so that the scripts format with the version
 * the repository now states. Unlike pnpm and Node it is not required: without it the scripts run with the old one.
 *
 * @module update/toolchain
 */

import type { ActionState, PackageManagerInstaller, ToolInstaller } from "@effected/github-actions";
import { PackageManagerCache } from "@effected/npm";
import type { PlanCache, UpdateMove } from "@savvy-web/sdk/plan";
import { SetupPackageManager, SetupRuntime, namesNamespace } from "@savvy-web/sdk/plan";
import type { FileSystem } from "effect";
import { Duration, Effect, Option, Path } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { formatUpdateBiomeKept, formatUpdateBiomeMoved } from "../format.js";
import { isolatedChild } from "../operations/child-env.js";
import type { InstalledBiome } from "../setup/biome.js";
import { detectBiomeVersion, installBiomeAt } from "../setup/biome.js";
import { DependencyCache, DependencyCacheState } from "../setup/dependency-cache.js";
import type { SetupError } from "../setup/error.js";
import type { Host } from "../setup/host.js";
import { installEnvironment } from "../setup/install.js";
import type { InstalledPackageManager } from "../setup/package-manager.js";
import { installPackageManager } from "../setup/package-manager.js";
import type { InstalledRuntime } from "../setup/runtimes.js";
import { installRuntime } from "../setup/runtimes.js";
import type { SetupContext } from "../steps/setup.js";
import { restoreStore, saveState } from "../steps/setup.js";

/** What an update's commands run with. */
export interface Toolchain {
	/** The pnpm that installs and runs scripts. */
	readonly manager: InstalledPackageManager;
	readonly runtimes: ReadonlyArray<InstalledRuntime>;
	/** Directories in front of a command's `PATH`, first wins. */
	readonly pathPrepends: ReadonlyArray<string>;
	/** The Biome among those directories, when the plan's tools have one. */
	readonly biome?: InstalledBiome | undefined;
}

/** The absolute path of the toolchain's own pnpm. */
export const pnpmCommand = (toolchain: Toolchain): string =>
	Option.match(toolchain.manager.binDir, { onNone: () => "pnpm", onSome: (directory) => `${directory}/pnpm` });

/**
 * The options of an update's pnpm child: the environment `setup` gives its install (`installEnvironment`), the
 * toolchain first on `PATH`, the repository as the working directory and none of the action's own credentials.
 */
export const pnpmChild = (params: {
	readonly toolchain: Toolchain;
	readonly root: string;
	/** The runner's temp directory. */
	readonly tempDirectory: string;
	/** The action's whole environment. */
	readonly environment: Readonly<Record<string, string>>;
	readonly platform: NodeJS.Platform;
	/** What `setup` and the plan add to a command's environment. */
	readonly variables: Readonly<Record<string, string>>;
	/** The store directory, when the store is cached. */
	readonly store?: string | undefined;
}) =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const { options } = yield* isolatedChild(path.join(params.tempDirectory, "silk", "_update"), {
			base: params.environment,
			platform: params.platform,
			extra: installEnvironment("pnpm", params),
			pathPrepends: params.toolchain.pathPrepends,
			cwd: params.root,
		});
		return options;
	});

/** The exact version a move wrote, when it is not the one in place: a range operator is not part of it. */
const movedTo = (
	moves: ReadonlyArray<UpdateMove>,
	kind: UpdateMove["kind"],
	name: string,
	inPlace: string | undefined,
): string | undefined => {
	const version = moves.find((move) => move.kind === kind && move.name === name)?.to.replace(/^[^0-9]*/, "");
	return version === undefined || version === "" || version === inPlace ? undefined : version;
};

/**
 * Installs the pnpm and Node that `moves` moved to and answers the toolchain with them in front.
 *
 * @remarks
 * Answers `current` itself, with nothing installed, when neither moved from what `current` holds. Fails with the
 * installer's own `SetupError`, whose failure is the install step's.
 */
export const activateToolchain = (params: {
	readonly moves: ReadonlyArray<UpdateMove>;
	/** What `setup` installed: its package manager, its runtimes and its `PATH` directories. */
	readonly current: Toolchain;
	readonly host: Host;
	/** The action's whole environment. */
	readonly environment: Readonly<Record<string, string>>;
	/** The runner's temp directory, where a version is checked. */
	readonly tempDirectory: string;
}): Effect.Effect<
	Toolchain,
	SetupError,
	ToolInstaller | PackageManagerInstaller | ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
> =>
	Effect.gen(function* () {
		const { current, moves, host, environment, tempDirectory } = params;
		const oldNode = current.runtimes.find((runtime) => runtime.name === "node");
		const nodeVersion = movedTo(moves, "runtime", "node", oldNode?.version);
		const pnpmVersion = movedTo(moves, "package-manager", "pnpm", current.manager.version);
		if (nodeVersion === undefined && pnpmVersion === undefined) return current;

		const node =
			nodeVersion === undefined
				? undefined
				: yield* installRuntime(
						new SetupRuntime({ name: "node", version: nodeVersion }),
						host,
						environment,
						tempDirectory,
					);
		const runtimes =
			node === undefined ? current.runtimes : [node, ...current.runtimes.filter((r) => r.name !== "node")];
		const manager =
			pnpmVersion === undefined
				? current.manager
				: yield* installPackageManager(
						new SetupPackageManager({ name: "pnpm", version: pnpmVersion }),
						runtimes,
						host,
						environment,
						tempDirectory,
					);

		// What was replaced leaves `PATH`; the manager stays ahead of the runtimes and both ahead of the tools.
		const replaced = new Set<string>([
			...Option.toArray(current.manager.binDir),
			...current.runtimes.map((runtime) => runtime.binDir),
		]);
		return {
			...current,
			manager,
			runtimes,
			pathPrepends: [
				...Option.toArray(manager.binDir),
				...runtimes.map((runtime) => runtime.binDir),
				...current.pathPrepends.filter((directory) => !replaced.has(directory)),
			],
		};
	});

/**
 * Installs the Biome the repository now states, when `setup` detected the one it installed, and puts its directory
 * where the old one is on `PATH`.
 *
 * @remarks
 * Answers `current` itself for a Biome the plan named, for none, and for an unchanged version. Never fails: a version
 * that cannot be read, a Biome that cannot be installed and the time limit each log a warning and answer `current`
 * with the `note` the report carries.
 */
export const refreshBiome = (params: {
	/** What the install answered. */
	readonly current: Toolchain;
	readonly workspace: string;
	readonly host: Host;
	/** The action's whole environment. */
	readonly environment: Readonly<Record<string, string>>;
	/** The runner's temp directory, where a version is checked. */
	readonly tempDirectory: string;
	readonly timeoutSeconds?: number | undefined;
}): Effect.Effect<
	{ readonly toolchain: Toolchain; readonly note?: string },
	never,
	ToolInstaller | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
	Effect.suspend(() => {
		const { current, workspace, host, environment, tempDirectory, timeoutSeconds } = params;
		const old = current.biome;
		if (old === undefined || old.source !== "config") return Effect.succeed({ toolchain: current });
		/** The version the repository now states, once it is read. */
		let stated: string | undefined;
		const refreshed = Effect.gen(function* () {
			const version = yield* detectBiomeVersion(workspace);
			if (version === old.version) return { toolchain: current };
			stated = version;
			const biome = yield* installBiomeAt({ version, source: "config" }, { host, environment, tempDirectory });
			yield* Effect.logInfo(formatUpdateBiomeMoved(version));
			const pathPrepends = current.pathPrepends.map((entry) => (entry === old.binDir ? biome.binDir : entry));
			return { toolchain: { ...current, pathPrepends, biome } };
		});
		const bounded =
			timeoutSeconds === undefined ? refreshed : Effect.timeout(refreshed, Duration.seconds(timeoutSeconds));
		return bounded.pipe(
			Effect.catch((error) => {
				const note = formatUpdateBiomeKept(old.version, stated);
				return Effect.as(Effect.logWarning(`${note} ${error.message}`), { toolchain: current, note });
			}),
		);
	});

/** The store as an update found it. */
export interface UpdateStore {
	/** The plan's `cache`, when it names a namespace. */
	readonly cache: PlanCache | undefined;
	/** The store directory every pnpm of the update is told, when there is a cache and a `HOME` to place it in. */
	readonly store: string | undefined;
	/** The state the restore left for `post`, when it left one. */
	readonly restored: Option.Option<DependencyCacheState>;
	/** The variables that tell pnpm where the store is, for the install, the scripts and the changesets. */
	readonly environment: Readonly<Record<string, string>>;
}

/** Restores the store under the identity of the checked-out commit. Call it before any file is edited. Never fails. */
export const restoreUpdateStore = (
	cache: PlanCache | undefined,
	manager: InstalledPackageManager,
	context: Pick<SetupContext, "workspace" | "host" | "environment">,
): Effect.Effect<UpdateStore, never, DependencyCache | ActionState> =>
	Effect.gen(function* () {
		if (cache === undefined || !namesNamespace(cache)) {
			return { cache: undefined, store: undefined, restored: Option.none(), environment: {} };
		}
		const { store, state } = yield* restoreStore(cache, manager, context);
		return {
			cache,
			store,
			restored: state,
			environment: store === undefined ? {} : PackageManagerCache.environment(manager.name, store),
		};
	});

/**
 * Leaves `post` the store under the identity it now has. Call it after an install that succeeded, and only then.
 * Never fails.
 */
export const keepUpdateStore = (
	restored: UpdateStore,
	manager: InstalledPackageManager,
	context: Pick<SetupContext, "workspace" | "host">,
): Effect.Effect<void, never, DependencyCache | ActionState> =>
	Effect.gen(function* () {
		const { cache, store } = restored;
		// No state means nothing to save: no write namespace, or a restore that did not complete.
		if (cache === undefined || store === undefined || Option.isNone(restored.restored)) return;
		const before = restored.restored.value;
		const service = yield* DependencyCache;
		// `restore: false` asks the backend for nothing and makes the key of the manager and lockfile as they now are.
		const now = yield* service.restore({
			cache: { ...cache, restore: false },
			manager,
			workspace: context.workspace,
			host: context.host,
			store,
		});
		if (Option.isNone(now.state)) return;
		yield* saveState(
			new DependencyCacheState({
				...now.state.value,
				// An exact restore of this very key leaves nothing to save.
				exact: before.exact && before.key === now.state.value.key,
				installed: true,
			}),
		);
	});
