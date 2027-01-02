/**
 * Root `savvy` CLI entry point using `effect/cli`.
 *
 * @remarks
 * Assembles the command pieces — the `init` and `check` top-level orchestrators,
 * `clean`, and the `changeset`, `commit`, `lint`, `repos` and `cloudflare` groups —
 * under a single `savvy` root command, then provides the merged runtime Layer stack
 * that satisfies every command's service requirements.
 *
 * The layer stack wires the silk-engine service layers over their v4
 * requirement channels:
 *
 * - `NodeServices.layer` — `FileSystem`, `Path`, `ChildProcessSpawner`, `Stdio`,
 *   and `Terminal`, consumed by every config reader, workspace service, git
 *   layer, and the CLI framework itself.
 * - `Git.layer` (from `@effected/git`) — the typed git service backing
 *   `BranchAnalyzer`, `ReposManager`, the commit hooks
 *   (`readBranchInfo` / `readSigningDiagnostic`), and `detectGitHubRepo`.
 * - Workspace services from `@effected/workspaces` — `WorkspaceRoot.layer`,
 *   `PackageManagerDetector.layer`, `WorkspaceCatalogs`, and a single root-bound
 *   `WorkspaceDiscovery.layer()` (the kit resolves the root through
 *   `WorkspaceRoot` from `process.cwd()` lazily on first use, so the CLI's
 *   startup cwd is the discovery root).
 * - Flat silk-engine services — `ChangesetConfigReader.layer`,
 *   `SilkPublishability.layer`, `ManagedSection.layer` (from
 *   `@effected/templates`) and `ConfigDiscovery.layer`. Tool resolution is the kit's
 *   `ToolDiscovery.layer` over `ChildProcessSpawner` plus a `LocalExec`, which
 *   `Workspaces.localExecLayer()` supplies from the detected package manager.
 *   Versioning classification
 *   is a pure `@effected/workspaces` value operation over `WorkspaceDiscovery`
 *   and the silk `PublishabilityDetector`, so it needs no layer of its own.
 * - Changesets-namespace services — `Changesets.ConfigInspector.layer`,
 *   `Changesets.ReleasePlanner.layer`, and `Changesets.BranchAnalyzer.layer`
 *   sharing a single `ConfigInspector` via `provideMerge`. `DepsRegen` is NOT
 *   part of AppLive: its graph is root-bound at layer build, so the deps
 *   commands compose `Changesets.makeDepsRegenDefault({ cwd })` per invocation
 *   against their parsed `--cwd` (platform services flow up to
 *   `NodeServices.layer` here).
 *
 * The CLI version is injected at build time via `process.env.__PACKAGE_VERSION__`.
 *
 * @internal
 */

import * as NodeServices from "@effect/platform-node/NodeServices";
import { CliAudience } from "@effected/cli-kit";
import { ToolDiscovery } from "@effected/commands";
import { Git } from "@effected/git";
import { ManagedSection } from "@effected/templates";
import {
	LockfileReader,
	PackageManagerDetector,
	WorkspaceCatalogs,
	WorkspaceDiscovery,
	WorkspaceRoot,
	Workspaces,
} from "@effected/workspaces";
import { ChangesetConfigReader, Changesets, ConfigDiscovery, Repos, SilkPublishability } from "@savvy-web/silk-engine";
import { Effect, Layer } from "effect";
import { CliConfig, Command, GlobalFlag } from "effect/cli";

import { changesetCommand } from "../commands/changeset/index.js";
import { checkCommand } from "../commands/check.js";
import { cleanCommand } from "../commands/clean.js";
import { checksAnOutput } from "../commands/cloudflare/check.js";
import { cloudflareCommand } from "../commands/cloudflare/index.js";
import { commitCommand } from "../commands/commit/index.js";
import { initCommand } from "../commands/init.js";
import { lintCommand } from "../commands/lint/index.js";
import { reposCommand } from "../commands/repos/index.js";

/* v8 ignore start -- CLI registration; each command tested via exported handler */

/**
 * Root `savvy` command nesting the two orchestrators and three command groups.
 */
export const rootCommand = Command.make("savvy").pipe(
	Command.withSharedFlags(CliAudience.flags()),
	Command.withSubcommands([
		initCommand,
		checkCommand,
		cleanCommand,
		commitCommand,
		changesetCommand,
		lintCommand,
		reposCommand,
		cloudflareCommand,
	]),
);

/**
 * Shared workspace services from `@effected/workspaces`, wired as a
 * self-contained unit and built ONCE (layers memoize by reference).
 * `WorkspaceDiscovery.layer()` is root-bound at first use via `WorkspaceRoot`
 * from the CLI's startup cwd — the single-root semantics every downstream
 * consumer (analyzer, deps-regen, publishability) assumes.
 */
const WorkspaceRootLive = WorkspaceRoot.layer;
const WorkspaceDiscoveryLive = WorkspaceDiscovery.layer().pipe(Layer.provide(WorkspaceRootLive));
const WorkspaceLive = Layer.mergeAll(WorkspaceRootLive, PackageManagerDetector.layer, WorkspaceDiscoveryLive);

/**
 * The typed git service, built once over the platform spawner and shared by
 * every git-consuming layer AND exposed to handlers that yield `Git` directly
 * (commit hooks, `detectGitHubRepo`).
 */
const GitLive = Git.layer;

/**
 * The workspace's catalogs, those a config dependency serves included: where
 * `savvy init` and `savvy check` read the Biome version. The dependency's
 * pnpmfile is imported in this process, from what is installed; nothing is ever
 * fetched, so a dependency that is not installed fails at once. (The subprocess
 * layer is for bundled programs, and fetches what is missing.)
 */
const CatalogsLive = WorkspaceCatalogs.layerWithConfigDependencies().pipe(
	Layer.provide(LockfileReader.layer()),
	Layer.provide(WorkspaceLive),
);

/**
 * Base layer membership: the kit's `ManagedSection` plus the silk-engine leaf
 * services (`ConfigDiscovery`, `SilkPublishabilityDetector`) that depend only on
 * the platform, plus the shared base layers (`WorkspaceLive`, `CatalogsLive`,
 * `ChangesetConfigReader`, `GitLive`) that `AppLive`'s
 * upper services build upon.
 */
const BaseLive = Layer.mergeAll(
	WorkspaceLive,
	CatalogsLive,
	GitLive,
	ChangesetConfigReader.layer,
	ManagedSection.layer,
	ConfigDiscovery.layer,
	SilkPublishability.layer,
);

/**
 * `ConfigInspector.layer` is built once via {@link Layer.provideMerge}: the merge
 * feeds that single `ConfigInspector` instance into `ReleasePlanner.layer` and
 * `BranchAnalyzer.layer` AND re-exposes it for the surviving `config validate`
 * handler that yields it directly, so it is never constructed twice per run.
 * `BranchAnalyzer.layer`'s v4 requirements are `ConfigInspector |
 * ChildProcessSpawner | FileSystem | Path` (the platform three flow up to
 * `NodeServices.layer`).
 */
const InspectorAndAnalyzerLive = Changesets.BranchAnalyzer.layer.pipe(
	Layer.provideMerge(Changesets.ReleasePlanner.layer),
	Layer.provideMerge(Changesets.ConfigInspector.layer),
);

/**
 * `Repos.ReposManager`, provided its `Repos.ReposConfigStore.layer` and
 * `Repos.ReposLockdown.layer` dependencies plus the shared `Git` service.
 * Platform requirements (`FileSystem`, `Path`) flow up to `NodeServices.layer`.
 */
const ReposGroupLive = Layer.mergeAll(Repos.ReposManager.layer, Repos.ReposDrift.layer).pipe(
	Layer.provide(Repos.ReposConfigStore.layer),
	Layer.provide(Repos.ReposLockdown.layer),
	Layer.provide(GitLive),
);

/**
 * `ToolDiscovery` from `@effected/commands`, wired to this workspace. Its
 * `LocalExec` contract — the argv prefix that runs a project-local binary — is
 * implemented by `Workspaces.localExecLayer()`, which reads the detected package
 * manager and the resolved workspace root. Both are already in `WorkspaceLive`,
 * and the layer is bound to a `const` so the single reference memoizes.
 */
const LocalExecLive = Workspaces.localExecLayer();
const ToolDiscoveryGroupLive = ToolDiscovery.layer.pipe(Layer.provide(LocalExecLive), Layer.provide(WorkspaceLive));

/**
 * The merged runtime Layer stack satisfying every command's service
 * requirements, still open on the platform services. Provided to
 * `rootCommand`'s assembled `Command.run` Effect by `main()` in `../main.js`,
 * which hands {@link CliPlatform} to `CliRuntime.main` so the platform is
 * provided once, at the edge; this module never runs anything itself.
 */
export const AppLive = Layer.mergeAll(ToolDiscoveryGroupLive, InspectorAndAnalyzerLive, ReposGroupLive).pipe(
	Layer.provideMerge(BaseLive),
);

/**
 * Core's built-in global flags for the whole program: `--help`, `--version`,
 * `--completions` and `--log-level`. Core's generic `--wizard` is trimmed —
 * savvy asks its own questions through `@effected/cli-kit/ui` screens. Provided
 * around the program by `main()`, inside `CliRuntime.main`'s environment, so
 * help, parsing and `CliAudience`'s interactive `--wizard` restore all read
 * it (the kit only restores a wizard its own gate removed, never one a
 * consumer's `builtIns` left out).
 */
export const CliConfigLive = CliConfig.layer({
	builtIns: [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.Completions, GlobalFlag.LogLevel],
});

/**
 * {@link rootCommand} on a command line, as `main()` runs it: `cloudflare check` with its arguments gets none of the
 * built-in flags, so each is an unrecognized flag there.
 */
export const runRoot = (version: string) => {
	const run = CliAudience.runWith(rootCommand, { version });
	return (argv: ReadonlyArray<string>) =>
		checksAnOutput(argv)
			? Effect.provideService(run(argv), CliConfig.CliConfig, CliConfig.make({ builtIns: [] }))
			: run(argv);
};

/** The platform `main()` passes to `CliRuntime.main`: Node's filesystem, path, stdio, terminal and spawner. */
export const CliPlatform = NodeServices.layer;
/* v8 ignore stop */
