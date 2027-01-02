---
"@savvy-web/silk": minor
---

## Features

### Cloudflare Workers

A repository with Workers can take each Worker's name and resources from one data file, `cloudflare.contract.jsonc`, and check a build before it deploys it. [docs/cloudflare.md](https://github.com/savvy-web/silk/blob/main/docs/cloudflare.md) has the whole guide.

* `@savvy-web/silk/cloudflare` exports `contract()` for a `cloudflare.config.ts`, so no config holds a resource id
* `savvy cloudflare check` refuses a build output that holds anything the contract file and the environment do not grant
* `savvy cloudflare migrate <app>` applies an app's D1 migrations to its local databases

```ts
import { contract } from "@savvy-web/silk/cloudflare";

const app = contract({ app: "orders", mode: ctx.mode });
```

The tools it works beside are optional peers of this package, from `catalog:cloudflare` of the pnpm plugin. A repository with no Worker installs none of them.
