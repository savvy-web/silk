---
"@savvy-web/silk-engine": patch
---

## Bug Fixes

`changeset deps detect` and `changeset deps regen` no longer diff from a stale local base branch. When the local `main` (or the configured `baseBranch`) is behind its remote-tracking branch, the merge-base is taken against the remote-tracking branch instead, so every dependency row no longer reads as `added`. A local base branch with commits its remote lacks is still used as it is, and nothing is fetched.
