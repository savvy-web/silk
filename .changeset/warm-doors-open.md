---
"@savvy-web/ai-plugins": minor
---

## Features

### Savvy Web API in Claude Code

The plugin now has a second MCP server, `savvy-api`. Run `/mcp`, choose it and sign in with your Savvy Web account to read your organization, its GitHub installations and the bot's recent runs. The plugin's `api` setting chooses production (the default), staging or a local gateway.

Turn the server off in `/mcp` if you do not use it. GitHub Copilot does not get it.

The plugin now needs Claude Code 2.1.271 or newer. An older version cannot load it.
