# Cloudflare Workers

Silk gives a repository with Workers one set of rules for them. A Worker's `cloudflare.config.ts` takes its name and its resources from the repository's contract file and from the environment's outputs, so no config holds a resource id. `savvy cloudflare check` reads a build output before it is deployed and refuses anything the contract and the environment do not grant. `savvy cloudflare migrate` applies D1 migrations to the local databases.

The examples use a made-up repository with the prefix `shop` and three apps, `apps/orders`, `apps/invoices` and `apps/console`.

## What to install

The Cloudflare tools come from the `cloudflare` catalog of `@savvy-web/pnpm-plugin-silk`, the pnpm config dependency. Use a release of it that has that catalog.

| Catalog entry | What it is |
| --- | --- |
| `cf` | The Cloudflare CLI: `cf build`, `cf dev`, `cf deploy` |
| `@cloudflare/config` | What a `cloudflare.config.ts` imports |
| `wrangler` | The dev server `cf build` and `cf dev` run on |
| `@cloudflare/vite-plugin` | The dev server of an app built with Vite |
| `@cloudflare/vitest-plugin` | Tests that run in the Workers runtime |
| `@cloudflare/workers-types` | Types of the Workers runtime |

Install `@savvy-web/silk` at the repository root. It carries the `savvy` command and the `@savvy-web/silk/cloudflare` module a config imports.

Each Worker's own `package.json` lists the tools `cf build` needs:

```json
{
  "name": "orders",
  "private": true,
  "type": "module",
  "scripts": {
    "predev": "savvy cloudflare migrate orders",
    "dev": "cf dev"
  },
  "devDependencies": {
    "@cloudflare/config": "catalog:cloudflare",
    "cf": "catalog:cloudflare",
    "wrangler": "catalog:cloudflare"
  }
}
```

`cf build` looks for a dev server in the app's own `package.json`. A `wrangler` listed only at the root does not count: the build stops with "No Cloudflare dev server is installed". An app built with Vite lists `@cloudflare/vite-plugin` instead.

The tools are optional peers of `@savvy-web/silk`, so a repository with no Worker installs none of them. The plugin also allows the build script of `workerd`, the runtime under `cf` and `wrangler`.

## The contract file

A repository keeps one `cloudflare.contract.jsonc` at its root. It is data, so the job that checks a deploy runs none of the repository's code to read it.

```jsonc
{
  // Every Worker's name starts with this.
  "prefix": "shop",
  // Other repositories' Workers that an app here may bind.
  "external": [
    {
      "app": "orders",
      "binding": "LEDGER",
      "production": { "worker": "vault-api", "entrypoint": "LedgerRpc" },
      "staging": { "worker": "vault-api", "entrypoint": "StagingLedgerRpc" },
      "preview": "staging"
    }
  ],
  // Apps here that no other app may bind.
  "isolated": ["console"]
}
```

| Field | Required | What it holds |
| --- | --- | --- |
| `$schema` | no | A JSON Schema's address, for an editor. Silk ignores it |
| `prefix` | yes | What every Worker's name starts with |
| `external` | no | The other repositories' Workers an app here may bind. Empty when left out |
| `external[].app` | yes | The app's directory name under `apps/` |
| `external[].binding` | yes | The binding's name, in capitals, digits and underscores. An app lists each name once |
| `external[].production.worker` | yes | The other Worker's name in production |
| `external[].production.entrypoint` | no | The exported class to bind. Left out, the Worker's default export |
| `external[].staging` | yes | The same two fields for staging |
| `external[].preview` | no | Only `"staging"`. A preview and a local build then get staging's Worker and entrypoint. Left out, they get none |
| `isolated` | no | Apps that no other app here may bind. Empty when left out |

A field that is not in this table is refused.

A Worker is never named in a config. Its name is the prefix, the app's directory and the target's suffix:

| Target | `orders`' Worker |
| --- | --- |
| production | `shop-orders` |
| staging | `shop-orders-staging` |
| a preview of pull request 12 | `shop-orders-pr-12` |
| local | `shop-orders-local` |

The prefix and each app's directory are lower-case letters, digits and dashes. Neither may be, or end in, `staging`, `local`, `preview` or `pr-<number>`. A Worker's name is at most 63 characters.

A mistyped `app` or `sibling()` name still gives a plausible Worker name, and only the check refuses it.

## The config

`contract()` takes the app's directory name and the mode `cf build` was given. This `apps/orders/cloudflare.config.ts` uses every lookup:

```ts
import { bindings, defineConfig, defineWorker, triggers } from "@cloudflare/config";
import { contract } from "@savvy-web/silk/cloudflare";

export default defineConfig((ctx) => {
  const app = contract({ app: "orders", mode: ctx.mode });
  const mail = app.queue("MAIL", { required: false });
  const ledger = app.external("LEDGER");

  return {
    worker: defineWorker({
      name: app.name,
      entrypoint: "./src/index.ts",
      compatibilityDate: "2026-09-01",
      workersDev: false,
      previewUrls: false,
      domains: app.hostname ? [app.hostname] : [],
      triggers: [
        ...(app.route ? [triggers.fetch(app.route)] : []),
        ...(mail && app.consumes ? [triggers.queue({ name: mail })] : []),
        ...(app.schedules ? [triggers.scheduled({ schedule: "0 * * * *" })] : []),
      ],
      env: {
        DB: bindings.d1(app.d1("DB", { required: true })),
        ...(mail ? { MAIL: bindings.queue({ name: mail }) } : {}),
        API_KEY: bindings.secretsStoreSecret(app.secret("API_KEY", { required: true })),
        CACHE: bindings.kv(app.kv("CACHE", { required: true })),
        LIMIT: bindings.rateLimit({
          ...app.rateLimit("LIMIT", { required: true }),
          simple: { limit: 100, period: 60 },
        }),
        FILES: bindings.r2(app.r2("FILES", { required: true })),
        INVOICES: bindings.worker({ worker: app.sibling("invoices") }),
        ...(ledger ? { LEDGER: bindings.worker(ledger) } : {}),
      },
    }),
  };
});
```

Keep `workersDev` and `previewUrls` at `false`. The check refuses anything else.

The mode is `cf build --mode production`, `staging` or `preview`. No mode is local development. Any other value is an error.

### The environment's outputs

A deployed mode reads what the environment provides from two JSON files. The messages call their source `tofu/production` and `tofu/staging`, the OpenTofu modules that write them. A preview uses staging's files.

The bindings file is keyed by app:

```json
{
  "orders": {
    "d1": { "DB": { "id": "22222222-1111-4111-8111-111111111111", "name": "shop-orders-db-staging" } },
    "queues": { "MAIL": "shop-orders-mail-staging" },
    "secrets": { "API_KEY": { "store_id": "22222222222222222222222222222222", "name": "ORDERS_API_KEY" } },
    "kv": { "CACHE": { "id": "22222222222222222222222222222222" } },
    "rate_limits": { "LIMIT": { "namespace_id": "2001" } },
    "r2": { "FILES": { "name": "shop-orders-files-staging" } }
  }
}
```

A secret is the id of its Secrets Store and its name in it, never its value. Every kind is optional, and an app with nothing may be left out. A field or a shape that is not shown here is refused.

The hostnames file gives each app the hostname its Worker answers on:

```json
{ "orders": "staging-orders.example.com" }
```

A preview has no hostname of its own. It answers on a route made from staging's hostname, with `pr-<number>` in place of `staging`. So staging's hostname must be `staging.<zone>` or `staging-<label>.<zone>`: `staging-orders.example.com` gives `pr-12-orders.example.com/*`. A hostname such as `orders.staging.example.com` is an error in a preview.

### Environment variables

| Variable | Read in | Holds |
| --- | --- | --- |
| `APP_BINDINGS` | production, staging, preview | The path of the bindings file |
| `APP_HOSTNAMES` | production, staging, preview | The path of the hostnames file |
| `APP_PULL_REQUEST` | preview | The pull request's number |

A local build reads none of them. A relative path is read from the directory the build runs in, which is the app's.

```bash
cd apps/orders
APP_BINDINGS=/path/to/bindings.json APP_HOSTNAMES=/path/to/hostnames.json \
  pnpm exec cf build --mode staging
```

The contract file is the nearest `cloudflare.contract.jsonc` at or above the working directory.

### What each lookup returns

With the contract file above, staging's outputs above and production's like them:

| Lookup | production | staging | preview of #12 | local |
| --- | --- | --- | --- | --- |
| `name` | `shop-orders` | `shop-orders-staging` | `shop-orders-pr-12` | `shop-orders-local` |
| `sibling("invoices")` | `shop-invoices` | `shop-invoices-staging` | `shop-invoices-pr-12` | `shop-invoices-local` |
| `external("LEDGER")` | `vault-api`, `LedgerRpc` | `vault-api`, `StagingLedgerRpc` | as staging | as staging |
| `d1("DB", …)` | production's `id` and `name` | staging's | staging's | `shop-orders-db-local` and a made-up id |
| `queue("MAIL", …)` | `shop-orders-mail` | `shop-orders-mail-staging` | as staging | `shop-orders-mail-local` |
| `secret("API_KEY", …)` | production's `storeId` and `secretName` | staging's | staging's | a made-up store id and `SHOP_ORDERS_API_KEY_LOCAL` |
| `kv("CACHE", …)` | production's `id` | staging's | staging's | a made-up id |
| `rateLimit("LIMIT", …)` | production's `namespace` | staging's | staging's | a made-up namespace, one for each binding |
| `r2("FILES", …)` | `shop-orders-files` | `shop-orders-files-staging` | as staging | `shop-orders-files-local` |
| `hostname` | `orders.example.com` | `staging-orders.example.com` | `undefined` | `undefined` |
| `route` | `undefined` | `undefined` | `pr-12-orders.example.com/*` in zone `example.com` | `undefined` |
| `consumes` | `true` | `true` | `false` | `true` |
| `schedules` | `true` | `true` | `false` | `true` |

- `required: true` makes a missing binding an error that names it. `required: false` returns `undefined`.
- Locally every binding exists, simulated, whatever `required` says. The made-up ids come from the local names, so they are the same on every run.
- `external()` returns `undefined` when the target gets none, and no `exportName` means the default export. Asking for a binding the contract file does not list for the app is an error.
- A preview does not consume a queue, because a queue has one consumer and it is staging's. It runs no schedule, because its crons would act on staging's data.

## `savvy cloudflare check`

The check runs in the job that holds the Cloudflare token, just before it deploys. It reads the build output as data. It runs nothing of the repository's, makes no network call and reads no token.

Take the contract file from a checkout of a commit you trust, not from the build. Give `--root` a directory that holds the build output and nothing else:

```bash
mkdir -p deploy/.cloudflare
cp -R apps/orders/.cloudflare/output deploy/.cloudflare/

pnpm exec savvy cloudflare check \
  --prefix shop --app orders --siblings orders,invoices,console \
  --environment staging \
  --bindings staging-bindings.json --hostnames staging-hostnames.json \
  --root deploy
```

```text
orders: the build output passes for staging
```

| Flag | Required | What it is |
| --- | --- | --- |
| `--prefix` | yes | The contract file's prefix. Another value is refused |
| `--app` | yes | The app the output was built for: its directory name under `apps/` |
| `--siblings` | yes | Every app's directory name, separated by commas |
| `--environment` | yes | `production`, `staging` or `preview` |
| `--bindings` | yes | The environment's bindings file. Staging's for a preview |
| `--hostnames` | yes | The environment's hostnames file. Staging's for a preview |
| `--root` | yes | The directory `cf deploy --prebuilt` will run in |
| `--pull-request` | for a preview | The pull request's number. Only with `--environment preview` |
| `--contract` | no | The contract file. By default the nearest `cloudflare.contract.jsonc` at or above the working directory |

Each flag may be given once.

| Exit | Meaning |
| --- | --- |
| 0 | The output passes |
| 1 | The output is refused, or something it needs could not be read. The reasons are printed on standard output. A pipe may cut a very long list short; the exit code stays 1 |
| 64 | The command was called wrongly |

`savvy cloudflare check --help` prints the help and exits 0. With more than one argument after `check`, and where another flag's value was expected, each of `--help`, `--version`, `--completions` and `--log-level` is an unrecognized flag and the command exits 64. So a call that names an output exits 0 only when that output was checked and passed.

A refusal looks like this:

```text
orders's build output is refused:
  - notes.txt is in the directory to deploy, which may hold only .cloudflare
```

### What it refuses

The directory:

- anything beside `.cloudflare/output`, and more than one Worker;
- a symbolic link anywhere;
- a bundle that does not match its manifest, or a file in it with an unsafe name;
- static assets with unsafe names, more than 20,000 of them, or one over 25 MiB.

The Worker:

- a name other than the prefix, the app and the target's suffix;
- a database, queue, secret, KV namespace, rate limit or R2 bucket that the environment does not provide to this app under that name;
- a service binding to anything but a sibling's Worker in the same target, or a Worker and entrypoint the contract file lists for this app and binding;
- a binding to an `isolated` app from another app;
- `domains` other than exactly the hostname the environment gives the app, a `workers.dev` address or a preview URL;
- in a preview, anything but exactly its one route: no queue consumer and no schedule;
- elsewhere, any route, and a queue consumer on a queue the environment does not provide to the app;
- a Durable Object class moved between Workers;
- log or trace destinations;
- a build made for another mode, and a local build;
- any field, binding kind or export kind the check does not know.

It also refuses an `isolated` name or an `external` app in the contract file that is not in `--siblings`. A field Cloudflare adds later is refused until silk decides what it may hold.

## `savvy cloudflare migrate`

Run it from the app's directory, as the app's `predev` script:

```bash
cd apps/orders
pnpm exec savvy cloudflare migrate orders
```

```text
orders: applying DB's migrations to shop-orders-db-local
```

Each directory `migrations/<BINDING>/` is applied, in name order, to the local database `contract()` gives that binding, with `cf d1 migrations apply --local`. It stops at the first that fails and exits 1. `cf` may ask before it applies a migration. Without a terminal it answers yes itself.

It changes only local databases. Migrations of a deployed database are the deploy's job.

The command reads `migrations/` from the directory it runs in, and does not check that the directory is the app you name. Run from the repository root, it prints `orders: no migrations to apply` and exits 0.
