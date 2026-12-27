# silk

The companion agent plugin for [`@savvy-web/silk`](../packages/silk): skills, agents, hooks and MCP tools that teach Claude Code and GitHub Copilot the Silk Suite's changeset, commit, lint and Turborepo conventions.

## Install

The plugin is distributed from the `savvy-web-systems` marketplace in this repository, not from npm.

**Claude Code:**

```sh
claude plugin marketplace add savvy-web/systems
claude plugin install silk@savvy-web-systems
```

Inside a session, `/plugin marketplace add savvy-web/systems` and `/plugin install silk@savvy-web-systems` do the same.

**GitHub Copilot CLI:**

```sh
copilot plugin marketplace add savvy-web/systems
copilot plugin install silk@savvy-web-systems
```

Requires a repository that uses `@savvy-web/silk` (it provides the `savvy` and `savvy-mcp` binaries the plugin calls), plus `bash`, `jq` and `git` on `PATH`. The Biome language server needs Biome installed in the project.

## What you get

- **Skills.** Five you can run as commands: `/silk:changeset` (create, squash, list, preview and check changesets, and the `.changeset/config.json` reference), `/silk:changeset-style`, `/silk:turbo`, `/silk:repos` (vendored reference repos) and `/silk:dogfood` (cross-repo dogfooding). Two the agent loads on its own, with no command: `commit-create` (the commit-message contract) and `pr-body` (pull-request descriptions).
- **Agents.** `changeset-manager` writes and reconciles changesets, and `turborepo` diagnoses Turborepo caching and task graphs.
- **MCP tools.** The `savvy-mcp` server gives structured answers about the workspace: layout, Turborepo state, Biome diagnostics, changesets, dependency changesets and vendored repos.
- **Savvy Web API** (Claude Code only). The `savvy-api` server reads your organization's data from the Savvy Web API, signed in with your own account. See [Savvy Web API](#savvy-web-api).
- **Biome language server.** Lint and format diagnostics on the files you edit.
- **Hooks.** A session-start orientation in projects that use `@savvy-web/silk`, guards that check commit messages, block direct Biome runs and writes into read-only vendored repos, keep agents out of the real `.envrc`, `.env` and `.dev.vars` files (the `.example` files stay open), block pushes while local `file:` overrides are linked, and validate changeset files as you write them.

Claude Code also gets two background monitors (dogfood mail, vendored-repo drift) and the `/silk:it2` iTerm2 pane skill, plus advisory nudges and an end-of-turn reminder when a branch has no changeset. Copilot has no equivalent for these. On Copilot the agent passes the project directory to each MCP tool, because the server cannot detect it there.

## Savvy Web API

You need an account at [savvyweb.systems](https://savvyweb.systems) that belongs to an organization. To sign in, run `/mcp` in Claude Code, choose `savvy-api` and follow the browser. There is no key or client id to copy. Its tools show your organization, its GitHub installations and the bot's recent runs, and change nothing.

- **If you do not use it,** turn the server off in `/mcp`. Until you sign in, it is listed there as needing authentication, and Claude Code mentions that once at startup. The rest of the plugin does not depend on it.
- **Another API.** The plugin's `api` setting chooses production (the default), staging or a local gateway. It is yours, not the repository's. Change it in `/plugin`, under **Installed**, `silk`, **Configure options**. Then start a new session, or run `/reload-plugins --force`. Each API has its own sign-in.
- **Permissions.** The tools have the same names on every API, so a rule that always allows one allows it on production too.

The setting needs Claude Code 2.1.271 or newer. An older version cannot load the plugin.

## Contributing

The plugin is built from one source for both hosts. Read [`CLAUDE.md`](CLAUDE.md) first; the design notes live in the repository's knowledge bundle, starting at [`okf/modules/silk-plugin.md`](../okf/modules/silk-plugin.md).

## License

[MIT](../LICENSE)
