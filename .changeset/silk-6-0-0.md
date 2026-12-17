---
"@savvy-web/silk": major
"@savvy-web/silk-core": major
"@savvy-web/silk-engine": major
"@savvy-web/cli": major
"@savvy-web/mcp": major
"@savvy-web/pnpm-plugin-silk": major
"@savvy-web/silk-action": major
"@savvy-web/ai-plugins": major
---

## Breaking Changes

Silk now ships from one repository, `savvy-web/silk`, and every package, the GitHub Action and the agent plugin release together at one version, starting at 6.0.0.

* The action is used as `savvy-web/silk@<ref>`; its `action.yml` sits at the repository root.
* `@savvy-web/silk-effects` is renamed `@savvy-web/silk-engine`.
* `@savvy-web/templates` is folded into `@savvy-web/silk-core`, which now runs in a Cloudflare Worker with no Node built-ins.
* `@savvy-web/changelog` is replaced by the `@savvy-web/silk/changelog` export. Point `.changeset/config.json`'s `changelog` at `"@savvy-web/silk/changelog"`; `savvy init` writes it and `savvy check` still accepts the old id.
* The interactive commit prompt and the commitlint `emojis` option are removed.

## Features

* `savvy commit lint` checks a message in-process with the Silk commit rules, now in `@savvy-web/silk-core` as `SilkCommitRules`, instead of spawning commitlint.
