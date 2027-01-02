---
"@savvy-web/silk-core": minor
---

## Features

### The `./cloudflare` entry point

`@savvy-web/silk-core/cloudflare` holds the rules for a repository's Cloudflare Workers, with no Node in them, so they also run in a Worker.

* `decodeContract` and `CloudflareContract` are the repository's contract file: its prefix, the other repositories' Workers its apps may bind, and its isolated apps
* `workerName` and `checkNaming` are how a Worker is named in production, staging, a preview and local development
* `parseBindings` and `addressOf` read an environment's `bindings` and `hostnames` outputs
* `checkOutput` gives every reason to refuse a build output, and none when it passes
