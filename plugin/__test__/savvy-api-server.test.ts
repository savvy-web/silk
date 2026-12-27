import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// What each host is given for the Savvy Web API: users sign in to the address that stands here.

const manifestOf = (path: string) =>
	JSON.parse(readFileSync(join(import.meta.dirname, "../builds", path), "utf8")) as Record<string, unknown>;

describe("the savvy-api server", () => {
	it("goes to the address the user chose, production unless they chose another", () => {
		const claude = manifestOf("claude/.claude-plugin/plugin.json");
		expect(claude.mcpServers).toMatchObject({
			// biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code placeholder
			"savvy-api": { type: "http", url: "${user_config.api}" },
		});
		expect(claude.userConfig).toMatchObject({
			api: {
				type: "string",
				default: "https://api.savvyweb.systems/v1/mcp",
				options: [
					"https://api.savvyweb.systems/v1/mcp",
					"https://staging-api.savvyweb.systems/v1/mcp",
					"http://localhost:8787/v1/mcp",
				],
			},
		});
	});

	it("is not given to Copilot, where its sign-in is untried", () => {
		expect(Object.keys(manifestOf("copilot/mcp.json").mcpServers as object)).toEqual(["savvy-mcp"]);
		expect(manifestOf("copilot/plugin.json")).not.toHaveProperty("userConfig");
	});
});
