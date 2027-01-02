# @savvy-web/silk-action

## 6.7.0

### Features

- A run hands over changes of up to 16,000,000 bytes, up from 10,000,000, so an update that rebuilds a large bundle fits. A bot that still has the lower limit refuses such a document and writes nothing. [#59][#59]

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @savvy-web/sdk | dependency | updated | ^0.31.0 | ^0.39.0 |
| @savvy-web/silk-core | dependency | updated | 6.6.0 | 6.7.0 |
| @savvy-web/silk-engine | dependency | updated | 6.6.0 | 6.7.0 |

[#59][#59]

### Thanks

Thanks to [@spencerbeggs](https://github.com/spencerbeggs) for their contributions!

[#59]: https://github.com/savvy-web/silk/pull/59

## 6.6.0

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @savvy-web/silk-core | dependency | updated | 6.5.0 | 6.6.0 |
| @savvy-web/silk-engine | dependency | updated | 6.5.0 | 6.6.0 |

## 6.5.0

### Features

- An `update` operation now reports the required peer dependencies it leaves unmet that were not unmet before it.

- The report, the log and the job summary name them, or say that the two states could not be compared

- A comparison that cannot be completed, or takes too long, never fails the update [#54][#54]

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @savvy-web/sdk | dependency | updated | ^0.28.0 | ^0.31.0 |
| @savvy-web/silk-core | dependency | updated | 6.4.0 | 6.5.0 |
| @savvy-web/silk-engine | dependency | updated | 6.4.0 | 6.5.0 |
| @effected/lockfiles | dependency | added | — | ^0.39.1 |

[#54][#54]

### Thanks

Thanks to [@savvy-web-staging](https://github.com/apps/savvy-web-staging) for their contributions!

[#54]: https://github.com/savvy-web/silk/pull/54

## 6.4.0

### Features

- A plan can carry an `update` operation, which moves a repository's versions and dependencies with no command of the plan's own.

- Moves Node, Bun, Deno, pnpm, Biome, config dependencies, dependencies and peer ranges, holding back versions younger than the repository's minimum release age

- Installs, renovates the files Silk manages, writes dependency changesets and runs the scripts named in `after`

- Runs those scripts with the Biome the update moved to when setup detected its version from the repository's config, keeping the old one and saying so in the report if the new one cannot be read or installed

- Reports what moved, what was held and how each step ended in the result, the log and the job summary

- Uploads whatever differs from the checkout even when a step failed, leaving paths under `.github/` out and naming them

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @effected/schemastore | dependency | removed | ^0.39.0 | — |
| @effected/commands | dependency | updated | ^0.31.0 | ^0.31.1 |
| @effected/crypto | dependency | updated | ^0.12.0 | ^0.12.1 |
| @effected/git | dependency | updated | ^0.51.0 | ^0.51.1 |
| @effected/github-actions | dependency | updated | ^0.47.0 | ^0.47.1 |
| @effected/http | dependency | updated | ^0.1.3 | ^0.1.4 |
| @effected/jsonc | dependency | updated | ^0.28.0 | ^0.28.1 |
| @effected/npm | dependency | updated | ^0.42.0 | ^0.42.1 |
| @effected/runtimes | dependency | updated | ^0.26.0 | ^0.26.1 |
| @effected/sbom | dependency | updated | ^0.25.0 | ^0.25.1 |
| @effected/semver | dependency | updated | ^0.27.0 | ^0.27.1 |
| @savvy-web/silk-core | dependency | updated | 6.3.0 | 6.4.0 |
| @effected/changesets | dependency | added | — | ^0.27.1 |
| @effected/package-json | dependency | added | — | ^0.38.1 |
| @effected/pnpm | dependency | added | — | ^0.11.1 |
| @effected/templates | dependency | added | — | ^0.25.1 |
| @effected/workspaces | dependency | added | — | ^0.54.1 |
| @savvy-web/sdk | dependency | added | — | ^0.28.0 |
| @savvy-web/silk-engine | dependency | added | — | 6.4.0 |

### Thanks

Thanks to [@spencerbeggs](https://github.com/spencerbeggs) for their contributions!

## 6.3.0

### Bug Fixes

- Cache entries now have the form `actions/cache` writes: `zstd` where the runner has it, and files recorded relative to the workspace. A store saved by an earlier release is still restored. Where the runner has `zstd`, as GitHub's own do, it does not count as an exact hit, so the first run after upgrading saves the store once more.
- A branch that holds an older dependency store of its own still saves the newer one when the default branch already holds the same key. A ref with no store of its own under the plan's namespaces reuses the entry it can read and saves nothing, a plan with `restore: false` included.
- When `npm` cannot pack or publish a package, what it printed is still shown in a warning annotation, and no longer passes through the action's logger. When `npm` is killed before it ends, the annotation still shows what it had written.

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @effected/commands | dependency | updated | ^0.30.1 | ^0.31.0 |
| @effected/crypto | dependency | updated | ^0.11.0 | ^0.12.0 |
| @effected/git | dependency | updated | ^0.50.1 | ^0.51.0 |
| @effected/github-actions | dependency | updated | ^0.46.11 | ^0.47.0 |
| @effected/http | dependency | updated | ^0.1.2 | ^0.1.3 |
| @effected/jsonc | dependency | updated | ^0.27.0 | ^0.28.0 |
| @effected/npm | dependency | updated | ^0.41.4 | ^0.42.0 |
| @effected/runtimes | dependency | updated | ^0.25.5 | ^0.26.0 |
| @effected/sbom | dependency | updated | ^0.24.9 | ^0.25.0 |
| @effected/schemastore | dependency | updated | ^0.38.4 | ^0.39.0 |
| @effected/semver | dependency | updated | ^0.26.0 | ^0.27.0 |
| @savvy-web/silk-core | dependency | updated | 6.2.0 | 6.3.0 |

### Thanks

Thanks to [@spencerbeggs](https://github.com/spencerbeggs) for their contributions!

## 6.2.0

### Breaking Changes

- A plan labelled `6.1` is now refused as an unsupported version, where release 6.1.0 accepted it. Label plans `6.0`. Events and results name `schemas/6.0/action.json`, so validate them against that document. The `6.1` documents are gone.

### Features

- The action now runs a plan with `publish`: it downloads the artifact an earlier run packed, checks each tarball against the plan's digest, and publishes to each registry with the npm the plan pins, as `latest` and through trusted publishing. A version that is already there with the same digest is left alone, and each package is reported as it finishes. The job needs `id-token: write`, the `token` input, and, for a private repository, `actions: read`.

- A version lower than the registry's `latest` is refused, as npm refuses it, and a package whose built manifest sets `publishConfig.tag` is not packed.

- A new input, `identity-registries`, lists the registries a publish gives the job's identity to, one `<registry URL> = <audience>` per line. For a listed registry the action mints the job's identity token for the audience, masks it, and publishes with it as the credential. Any other registry but npm's own gets neither that nor trusted publishing, and a line naming npm's own registry is refused. On a listed registry the action itself refuses a version lower than `latest`, because npm cannot read the registry with that credential to check.

#### The job's token for one operation

- A `run` operation with `githubToken: true` gets the `token` input, the job's token by default, as `GITHUB_TOKEN`. The action hands it to nothing else in the plan.

#### Upload what a plan changed

- A plan with `artifacts` uploads everything that differs from the checked-out commit once every operation has succeeded, as one `changes.json` document. The result's `artifacts` names each upload with its id, SHA-256 and size. A change the document cannot hold exactly, such as a symbolic link or a file that is not UTF-8, fails the job. The document holds file content, so anyone who can read the run's artifacts can read it.

#### One contract label, 6.0

- The action is in a soft launch and its contract is not versioned yet. The plan, event, result, changes and config documents are all labelled `6.0` and change in place until the public announcement. The action sends plan version `1.0`, where release 6.1.0 sent `1.1`.

#### Packing a release

- The plan contract describes packing and publishing a release: an artifact of source `packages`, a `publish` section, and the hosted `packages.json` schema of the index of a packed release.

- An artifact of source `packages` now packs. Each package the plan lists is packed with the npm the plan pins, and its tarball, SBOM, API model and documentation bundle are uploaded as one artifact, with their index in a second one named `<name>-index`. A package that cannot be packed is named with its reason in the result and the job summary, and nothing is uploaded. With `dryRun` the packages are packed and checked against their registries, and none is uploaded. That check includes the versions a package requires from outside the release: one that is not on the registry fails the package with `dependency-missing`.

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @effect/platform-node | dependency | updated | 4.2.1 | 4.2.2 |
| @effected/commands | dependency | updated | ^0.29.0 | ^0.30.1 |
| @effected/git | dependency | updated | ^0.49.4 | ^0.50.1 |
| @effected/github-actions | dependency | updated | ^0.46.7 | ^0.46.11 |
| @effected/npm | dependency | updated | ^0.41.1 | ^0.41.4 |
| @effected/runtimes | dependency | updated | ^0.25.3 | ^0.25.5 |
| @effected/schemastore | dependency | updated | ^0.38.2 | ^0.38.4 |
| @savvy-web/silk-core | dependency | updated | 6.1.0 | 6.2.0 |
| effect | dependency | updated | 4.2.1 | 4.2.2 |
| @effected/http | dependency | added | — | ^0.1.2 |
| @effected/sbom | dependency | added | — | ^0.24.9 |
| @effected/semver | dependency | added | — | ^0.26.0 |

### Thanks

Thanks to [@spencerbeggs](https://github.com/spencerbeggs) for their contributions!

## 6.1.0

### Features

#### Turbo's remote cache for a plan

- A plan's `cache.turbo` (an `api` address and a `token`) gives the dependency install and every operation `TURBO_API`, `TURBO_TOKEN` and `TURBO_TEAM=silk`. The plan's commands get the token on purpose, and what it may write is the cache's decision. The action masks it, and the result says whether access was given as `turboCache`. An inline plan must take the token from a value that is already masked, because the runner prints the `plan` input before the action starts.

#### A save-only dependency cache

- `cache.restore: false` saves under `cache.write` and restores nothing. It needs a `write` and an empty `read`.

#### Plan version 1.1

- The action asks for plan version `1.1` and reads plans labelled `6.0` or `6.1`. The events and results it sends name the `6.1` action document, so a consumer that validates them must read `6.1` first.

#### A longer wait for a plan that is not ready

- A plan request answered `503` is asked again every 5 seconds for about a minute, and the whole wait is at most 90 seconds. [#42][#42]

### Thanks

Thanks to [@spencerbeggs](https://github.com/spencerbeggs) for their contributions!

[#42]: https://github.com/savvy-web/silk/pull/42

## 6.0.5

### Maintenance

- Released in lockstep with `@savvy-web/cli@6.0.5`, `@savvy-web/pnpm-plugin-silk@6.0.5`, `@savvy-web/silk@6.0.5` (fixed version group).

## 6.0.4

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @effected/git | dependency | updated | ^0.49.2 | ^0.49.4 |
| @effected/github-actions | dependency | updated | ^0.46.3 | ^0.46.7 |
| @effected/npm | dependency | updated | ^0.40.3 | ^0.41.1 |
| @effected/runtimes | dependency | updated | ^0.25.2 | ^0.25.3 |
| @effected/schemastore | dependency | updated | ^0.38.0 | ^0.38.2 |

### Thanks

Thanks to [@spencerbeggs](https://github.com/spencerbeggs) for their contributions!

## 6.0.3

### Maintenance

- Released in lockstep with `@savvy-web/pnpm-plugin-silk@6.0.3`, `@savvy-web/silk@6.0.3` (fixed version group).

## 6.0.2

### Maintenance

- Released in lockstep with `@savvy-web/pnpm-plugin-silk@6.0.2`, `@savvy-web/silk-engine@6.0.2` (fixed version group).

## 6.0.1

### Maintenance

- Released in lockstep with `@savvy-web/ai-plugins@6.0.1`, `@savvy-web/pnpm-plugin-silk@6.0.1` (fixed version group).

## 6.0.0

### Breaking Changes

- Silk now ships from one repository, `savvy-web/silk`, and every package, the GitHub Action and the agent plugin release together at one version, starting at 6.0.0.

- The action is used as `savvy-web/silk@<ref>`; its `action.yml` sits at the repository root.

- `@savvy-web/silk-effects` is renamed `@savvy-web/silk-engine`.

- `@savvy-web/templates` is folded into `@savvy-web/silk-core`, which now runs in a Cloudflare Worker with no Node built-ins.

- `@savvy-web/changelog` is replaced by the `@savvy-web/silk/changelog` export. Point `.changeset/config.json`'s `changelog` at `"@savvy-web/silk/changelog"`; `savvy init` writes it and `savvy check` still accepts the old id.

- The interactive commit prompt and the commitlint `emojis` option are removed.

- The action's JSON Schema documents move to `https://raw.githubusercontent.com/savvy-web/silk/main/schemas/6.0/`: `plan.json`, and `action.json`, one document for both events and the run result, which replaces `silk-event` and `silk-result`. Every payload's `$schema` names the new URL.

### Features

- `savvy commit lint` checks a message in-process with the Silk commit rules, now in `@savvy-web/silk-core` as `SilkCommitRules`, instead of spawning commitlint.
- `SilkConfig` in `@savvy-web/silk-core` is the schema of a repository's `.config/silk.toml`, starting with a `[commit]` table, published as `schemas/6.0/config.json`. [#12][#12]

### Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @effected/commands | dependency | updated | ^0.28.0 | ^0.29.0 |
| @effected/git | dependency | updated | ^0.49.0 | ^0.49.2 |
| @effected/github-actions | dependency | updated | ^0.46.1 | ^0.46.3 |
| @effected/npm | dependency | updated | ^0.40.2 | ^0.40.3 |
| @effected/runtimes | dependency | updated | ^0.25.0 | ^0.25.2 |
| @effected/schemastore | dependency | updated | ^0.37.4 | ^0.38.0 |

[#12][#12]

### Thanks

Thanks to [@spencerbeggs](https://github.com/spencerbeggs) for their contributions!

[#12]: https://github.com/savvy-web/silk/pull/12
