# Migrating to Silk 6

Silk 6.0.0 is the first release from `savvy-web/silk`, which merges `savvy-web/systems` (the packages and the agent plugin) and `savvy-web/silk-action` (the action). Every package and the action now release together at one version. This page lists what each consumer changes.

## Package renames

| Before (5.x) | From 6.0.0 |
| --- | --- |
| `@savvy-web/silk-effects` | `@savvy-web/silk-engine` |
| `@savvy-web/changelog` | `@savvy-web/silk/changelog`, an export of `@savvy-web/silk` |
| `@savvy-web/templates` | part of `@savvy-web/silk-core` |
| `@savvy-web/pnpm-plugin-silk` | unchanged name; the source moved to `packages/pnpm-plugin` |
| `savvy-web/silk-action` (the action) | `savvy-web/silk`, whose `action.yml` is at the repository root |

`@savvy-web/silk`, `@savvy-web/silk-core`, `@savvy-web/cli` and `@savvy-web/mcp` keep their names.

## Each consumer

- **Every repository on changesets.** Change the changelog entry in `.changeset/config.json` from `"@savvy-web/changelog"` to `"@savvy-web/silk/changelog"`, and drop any `@savvy-web/changelog` devDependency: `@savvy-web/silk` carries the export. `savvy init` makes both changes, and the CLI and the MCP tools still recognize the old entry while a repository moves.
- **The Silk actions** (`silk-release-action` and `silk-update-action` today): replace the `@savvy-web/silk-effects` dependency with `@savvy-web/silk-engine` and rename the imports. The exports are the same, apart from the commitlint prompt, which is gone.
- **The bot.** It takes the shared schemas, the `PrBody` contract and the commit rules from `@savvy-web/silk-core`, which imports nothing from Node and runs in a Worker, in place of the local copies it keeps now.
- **Workflows that run the action.** Change `uses: savvy-web/silk-action@<ref>` to `uses: savvy-web/silk@<ref>`. The inputs and outputs are unchanged. The schema documents moved to `https://raw.githubusercontent.com/savvy-web/silk/main/schemas/6.0/`: `plan.json`, `action.json` (events and the run result, which used to be two documents) and `config.json`, new, for `.config/silk.toml`. A payload's `$schema` names the new URL.
- **The agent plugin.** The marketplace stays at `savvy-web/systems`, so nothing changes for installed plugins. The plugin's source now lives in this repository's `plugin/`.

## After the first release

Deprecate the retired packages on npm so installs point at their replacements:

```bash
npm deprecate "@savvy-web/changelog@*" "Moved to @savvy-web/silk/changelog (an export of @savvy-web/silk 6). See https://github.com/savvy-web/silk/blob/main/docs/migrating-to-6.md"
npm deprecate "@savvy-web/silk-effects@*" "Renamed to @savvy-web/silk-engine. See https://github.com/savvy-web/silk/blob/main/docs/migrating-to-6.md"
npm deprecate "@savvy-web/templates@*" "Folded into @savvy-web/silk-core. See https://github.com/savvy-web/silk/blob/main/docs/migrating-to-6.md"
```
