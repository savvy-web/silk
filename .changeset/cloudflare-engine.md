---
"@savvy-web/silk-engine": minor
---

## Features

### The `./cloudflare` entry point

`@savvy-web/silk-engine/cloudflare` holds what reads and runs on Node for a repository with Cloudflare Workers. It is apart from the root entry point, so a Worker's config does not load the whole engine.

* `contract()` gives a `cloudflare.config.ts` its Worker's name and resources
* `findContractFile` and `readContract` find and read the repository's `cloudflare.contract.jsonc`
* `readOutput` reads a build output as data and refuses a layout that is not one
* `applyLocalMigrations` applies an app's D1 migrations to its local databases
