# Documentation

- [The contract](./04-contract.md): the plan, event, result and changes documents: their fields, the setup and cache sections and every way setup can fail, where the committed JSON Schema documents live and how `$schema` names them, the routes and headers the bot serves, the versioning rule, and why every entry sets `drift: "open"` for now.
- [The release workflow](./release.yml.md): the `release.yml` a repository adds to publish a release, how it differs from `silk.yml`, the npm trusted publisher and the `identity-registries` input.
- [Cloudflare Workers](./cloudflare.md): the catalog, `cloudflare.contract.jsonc`, a config that uses `contract()`, and `savvy cloudflare check` and `migrate`.
- [Bundler notes](./03-bundler-notes.md): the forensic record behind the per-need `[action.build]` options in `effected.toml`: when `ignore` is required, why `nativeDynamicImports` has no counterpart under the rolldown bundler, and how the recorded cases were diagnosed.

- [Migrating to Silk 6](./migrating-to-6.md): what each consumer changes for the monorepo release.

The repository's overview is the [README](../README.md). Conventions for contributors are in the `CLAUDE.md` files at the root and in each package; the action's are in `action/CLAUDE.md`, `action/src/CLAUDE.md` and `action/__test__/CLAUDE.md`.
