---
"@savvy-web/cli": patch
---

## Bug Fixes

`savvy changeset init` writes `"format": false` into `.changeset/config.json`. With `@changesets/cli` 3.2 or later, the default `"auto"` finds Biome installed and hands it the `CHANGELOG.md` files, which Biome does not format, so `changeset version` fails. A repository initialised earlier should add the key by hand.
