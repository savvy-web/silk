---
"@savvy-web/silk-action": minor
---

## Features

A plan can carry an `update` operation, which moves a repository's versions and dependencies with no command of the plan's own.

* Moves Node, Bun, Deno, pnpm, Biome, config dependencies, dependencies and peer ranges, holding back versions younger than the repository's minimum release age
* Installs, renovates the files Silk manages, writes dependency changesets and runs the scripts named in `after`
* Reports what moved, what was held and how each step ended in the result, the log and the job summary
* Uploads whatever differs from the checkout even when a step failed, leaving paths under `.github/` out and naming them
