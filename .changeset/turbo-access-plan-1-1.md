---
"@savvy-web/silk-action": minor
---

## Features

### Turbo's remote cache for a plan

A plan's `cache.turbo` (an `api` address and a `token`) gives the dependency install and every operation `TURBO_API`, `TURBO_TOKEN` and `TURBO_TEAM=silk`. The plan's commands get the token on purpose, and what it may write is the cache's decision. The action masks it, and the result says whether access was given as `turboCache`. An inline plan must take the token from a value that is already masked, because the runner prints the `plan` input before the action starts.

### A save-only dependency cache

`cache.restore: false` saves under `cache.write` and restores nothing. It needs a `write` and an empty `read`.

### Plan version 1.1

The action asks for plan version `1.1` and reads plans labelled `6.0` or `6.1`. The events and results it sends name the `6.1` action document, so a consumer that validates them must read `6.1` first.

### A longer wait for a plan that is not ready

A plan request answered `503` is asked again every 5 seconds for about a minute, and the whole wait is at most 90 seconds.
