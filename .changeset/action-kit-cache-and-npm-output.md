---
"@savvy-web/silk-action": patch
---

## Bug Fixes

- Cache entries now have the form `actions/cache` writes: `zstd` where the runner has it, and files recorded relative to the workspace. A store saved by an earlier release is still restored. Where the runner has `zstd`, as GitHub's own do, it does not count as an exact hit, so the first run after upgrading saves the store once more.
- A branch that holds an older dependency store of its own still saves the newer one when the default branch already holds the same key. A ref with no store of its own under the plan's namespaces reuses the entry it can read and saves nothing, a plan with `restore: false` included.
- When `npm` cannot pack or publish a package, what it printed is still shown in a warning annotation, and no longer passes through the action's logger. When `npm` is killed before it ends, the annotation still shows what it had written.
