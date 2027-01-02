---
"@savvy-web/pnpm-plugin-silk": minor
---

## Features

### The `cloudflare` catalog

The plugin serves `cf`, `wrangler`, `@cloudflare/config`, `@cloudflare/vite-plugin`, `@cloudflare/vitest-plugin` and `@cloudflare/workers-types` as `catalog:cloudflare`. They are optional peers of `@savvy-web/silk`, so a repository with no Worker installs none of them.

The plugin also allows the build script of `workerd`, the runtime under `cf` and `wrangler`, in every repository that installs it.
