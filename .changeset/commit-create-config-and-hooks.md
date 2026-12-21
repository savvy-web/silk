---
"@savvy-web/ai-plugins": patch
---

## Bug Fixes

- The commit-create scripts find the repository's commitlint config the way commitlint does (`lib/configs/commitlint.config.ts`, then a root `commitlint.config.*`, a `.commitlintrc*` or a `commitlint` key in `package.json`), fall back to the Silk preset when there is none, and otherwise stop with a plain message instead of refusing every commit.
- `commit.sh` refuses to commit, and names `pnpm run prepare`, when the repository has husky but its git hooks are not installed, as in a worktree installed with `--ignore-scripts`. Before, the commit went through without its pre-commit and commit-msg hooks.
