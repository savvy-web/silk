---
"@savvy-web/cli": minor
---

## Features

### `savvy cloudflare check`

Holds one app's Cloudflare build output to the repository's `cloudflare.contract.jsonc` and the environment's outputs, for the job that deploys it. It reads the output as data, makes no network call and reads no token.

* Exit 0 means that the output was checked and passed, 1 that it is refused, with the reasons on standard output, and 64 that the command was called wrongly
* A built-in flag such as `--help` among the arguments of a check is a usage error, so it does not stand in for a pass

### `savvy cloudflare migrate`

`savvy cloudflare migrate <app>` applies an app's D1 migrations to its simulated local databases. Run it from the app's directory, for example as its `predev` script.
