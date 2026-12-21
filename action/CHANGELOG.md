# @savvy-web/silk-action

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
