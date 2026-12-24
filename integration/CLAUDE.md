# integration/CLAUDE.md

The scenario runner: see `README.md` for what it does and how to run it.

## Rules

- The runner acts only on the repositories in `src/repos.ts`. Never widen the allowlist, loosen its matching, or add a code path that reaches a repository without `resolveTestRepository`. The test repositories share the savvy-web org with real ones.
- A phase the bot does not handle yet is `pending`, with a reason. Never write an expectation that passes when nothing happens, and never count pending as a pass.
- No retries that hide a failure, and no merges: a run opens and closes pull requests, and commits to `main` only its own `.changeset/scenario-*.md`, which it removes again, and only of a repository marked `mainWrites` in `src/repos.ts`.
- Tests use the kit's `layerTest` doubles and `TestClock`. Never let a test reach GitHub.
- `scenarios/*/files/**` and `scenarios/*/files-again/**` are content for the test repositories, some of it broken on purpose. markdownlint skips it.
