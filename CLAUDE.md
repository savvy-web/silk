# CLAUDE.md

Guidance for Claude Code in `savvy-web/silk`, the Silk monorepo.

## What this is

Silk is the Savvy Web dev-tooling system, in one repository that releases at one version: every package below and the action move together in one changesets `fixed` group (6.0.0 is the first release from here). It merged two repositories: `savvy-web/systems` (the packages and the agent plugin; that repository keeps only the plugin marketplace) and `savvy-web/silk-action` (the action). [README.md](./README.md) has the packages table; [docs/migrating-to-6.md](./docs/migrating-to-6.md) has what changed for consumers.

## Layout

- `packages/silk` (`@savvy-web/silk`): the one install target. The config entry points, the Biome asset, the `savvy`/`savvy-mcp` bins it carries, and `@savvy-web/silk/changelog`, the changesets changelog (the old `@savvy-web/changelog` package). `layers.json` declares the layers (L4 silk, L3 cli/mcp, L2 engine, L1 core) and `package-layering.test.ts` enforces them.
- `packages/cli` (`@savvy-web/cli`) and `packages/mcp` (`@savvy-web/mcp`): the two front ends.
- `packages/engine` (`@savvy-web/silk-engine`, was `silk-effects`): the Node services the CLI, the MCP server and the other Silk actions share.
- `packages/core` (`@savvy-web/silk-core`): what must run anywhere, a Cloudflare Worker included: schemas, tagged errors, the `PrBody` contract, the commit rules (`SilkCommitRules`, on `@effected/git/commit`), the workspace-analysis schemas and the file templates (the old `@savvy-web/templates`).
- `packages/pnpm-plugin` (`@savvy-web/pnpm-plugin-silk`): the pnpm config dependency that serves the catalogs.
- `plugin/` (`@savvy-web/ai-plugins`, private): the agent plugin source, built by pluginfinity into the committed `plugin/builds/claude` and `plugin/builds/copilot`. Never edit `plugin/builds/`; run its build.
- `action/` (`@savvy-web/silk-action`, private): the GitHub Action. `action.yml` sits at the repository root so the action is `savvy-web/silk@<ref>`; its bundles are committed under `action/dist/`. Its own rules: `action/CLAUDE.md`.
- `e2e/silk`: the packed-install proof (private, test only).
- `integration` (`@integration/silk`): the scenario runner, which drives the savvy-web test repositories through the staging bot (private, never published; see `integration/README.md`).
- `schemas/`: the action's published plan, event and result JSON Schemas. `docs/`: the action contract and notes. `lib/scripts/`: repository scripts.

Each package has its own `CLAUDE.md`, loaded when you work in its tree.

## Rules

- **Core has no Node.** `@savvy-web/silk-core` imports no `node:` module and no package that does; the bot (a Worker) depends on it. Anything that touches the filesystem, a subprocess or the network goes in the engine. Core's build proves it: its bundle has no `node:` input.
- Edges between packages are `workspace:*` and follow `layers.json`; never import upward.
- Effect v4 only, from `catalog:effected`; the vendored source at `.repos/effect` settles what v4 exports. Never write under `.repos/`.
- Tests live in `__test__/`, never in `src/`. Relative imports use `.js`; built-ins use `node:`.
- Commits are conventional and DCO signed, through the silk plugin's `commit-create` skill. PR bodies follow its `pr-body` skill.
- Never run Biome directly: use `pnpm lint`, `pnpm lint:fix` or the savvy-mcp `biome_check` tool.
- A `file:` override in `pnpm-workspace.yaml` (a dogfood link to a sibling checkout) blocks every push, and CI withholds the jobs that install while one is present.
- Every release changes all eight packages together: a changeset that names one of them versions them all.

## Commands

```bash
pnpm build        # every package's dist/prod, the action bundle and the plugin builds (Turbo)
pnpm typecheck    # effect-tsgo over every package
pnpm test         # the whole Vitest suite; the e2e packed install needs the build first
pnpm lint         # Biome
pnpm lint:md      # markdownlint
pnpm test:hooks   # the plugin's BATS suite
pnpm validate     # the committed action bundles match a fresh build
pnpm schema:check # the committed action schemas match their source
pnpm catalog:check
```

Run one package's tests with `pnpm vitest run packages/<name>`.
