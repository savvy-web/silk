---
"@savvy-web/silk-engine": minor
---

## Features

`Changesets.makeDepsRegenDefault` accepts a `pnpm` option, the command and environment a config dependency is fetched with.

```ts
Changesets.makeDepsRegenDefault({ cwd, pnpm: { command: "/path/to/pnpm", env: {} } });
```
