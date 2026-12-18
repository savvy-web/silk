# Contributing

Thank you for considering contributing to Silk. This document explains how to set up your environment and submit changes.

## Prerequisites

- **Node.js** >= 24.11.0 (`engines` in `package.json`); the dev container pins 26.7.0 (`devEngines`)
- **pnpm** 12 (the exact version is `devEngines.packageManager` in `package.json`)
- **Git** with commit signing configured (recommended)

## Setup

```bash
git clone https://github.com/savvy-web/silk.git
cd silk
pnpm install
pnpm exec savvy repos sync
```

`savvy repos sync` materializes `.repos/` — read-only vendored upstream source
(currently `effect`, pinned to the version this repo installs). A plain clone
leaves those submodules empty, and a GitHub tarball download cannot carry them
at all. The trees are checked out filesystem-read-only on purpose: read them,
never edit them, and re-pin with `pnpm exec savvy repos pin` in the same commit
as the dependency bump that made the pin stale.

## Development Commands

| Command | Description |
| --- | --- |
| `pnpm build` | Build every package, the action bundle and the plugin builds |
| `pnpm test` | Run the whole test suite |
| `pnpm test:coverage` | Run it with coverage |
| `pnpm test:hooks` | Run the plugin's BATS suite |
| `pnpm lint` | Run Biome checks (no auto-fix) |
| `pnpm lint:fix` | Run Biome with auto-fix (safe fixes only) |
| `pnpm typecheck` | Run TypeScript type checking via Turbo |
| `pnpm lint:md` | Lint markdown files |
| `pnpm validate` | Check that the committed action bundles are fresh |
| `pnpm changeset` | Write a changeset describing your change |
| `pnpm exec savvy repos sync` | Materialize the vendored `.repos/` sources |

The workspace layout and the rule that keeps `@savvy-web/silk-core` free of Node are in `CLAUDE.md`. Every package and the action release together at one version.

## Code Quality Standards

- **Formatter:** Biome 2.5.12 -- tabs, 120-character line width
- **Linting:** Biome with strict rules including `noImportCycles`, `useExplicitType` for exports, and `useNodejsImportProtocol`
- **TypeScript:** Strict mode, ES2022 target, bundler module resolution
- **Testing:** Vitest, with tests under each package's `__test__/`
- **Imports:** Use `.js` extensions in all imports; use `node:` protocol for Node.js built-ins; separate type imports

## Pre-commit Hooks

The repository uses Husky with lint-staged. When you commit:

- TypeScript/JavaScript files are checked and fixed with Biome
- `package.json` files are sorted and formatted
- Markdown files are linted with `markdownlint-cli2`
- YAML files are formatted and validated
- TypeScript changes trigger a full typecheck

## Contribution Process

1. **Fork and branch** -- Create a feature branch from `main`
2. **Make changes** -- Follow the code quality standards above
3. **Add a changeset** -- Run `pnpm changeset` to describe your change
4. **Test** -- Run `pnpm build` and `pnpm test` and ensure every test passes
5. **Commit** -- Use [Conventional Commits](https://www.conventionalcommits.org/) format (enforced by commitlint)
6. **Submit a PR** -- PR titles must also follow Conventional Commits format

## Developer Certificate of Origin (DCO)

All commits must be signed off to certify that you have the right to submit the contribution under the project's license. Add `Signed-off-by` to your commits:

```bash
git commit -s -m "feat: add new feature"
```

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
