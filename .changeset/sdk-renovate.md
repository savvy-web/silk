---
"@savvy-web/cli": minor
---

## Features

### Silk's managed files come from `@savvy-web/sdk/renovate`

`savvy init` and `savvy check` take the hook sections, the changeset, markdownlint and config files and their paths from `@savvy-web/sdk/renovate`, the same source the other Silk tools use. The files written are the same.

### The Biome version comes from your workspace catalogs

`savvy init` moves each `biome.json` `$schema` to the version your pnpm catalogs give `@biomejs/biome`, and `savvy check` compares against that version. A version built into the CLI is no longer used.

- With no catalog entry for `@biomejs/biome`, every `$schema` is left as it is and `savvy check` says nothing about it
- Only an exact release counts; a range such as `^2.6.0` is no version. The default catalog's exact version decides, else the one exact version that all exact entries agree on
- Otherwise every `$schema` is left alone and you are told why, also when a config dependency that serves the catalog is not installed. Nothing is fetched

## Bug Fixes

- A hook or config that `savvy init` cannot handle no longer stops the lint and commit steps: the other files are written and the step fails afterwards, naming each
- The functions `@savvy-web/cli` exports changed type: `runChangesetInit` no longer takes `skipMarkdownlint`, and the init and check steps require different services
