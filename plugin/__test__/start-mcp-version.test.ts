import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The launcher's fallback runs `@savvy-web/mcp@<the plugin's own version>`. That names a published release only
// while the two packages version together, and only while the launcher really reads the manifest the release bumps.
// The bats suite covers the launcher in depth but does not run in CI, so the version contract is pinned here.

const pluginDir = join(import.meta.dirname, "..");
const repoRoot = join(pluginDir, "..");

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const versionOf = (path: string): string => (readJson(path) as { version: string }).version;

const targets = [
	{ target: "claude", manifest: ".claude-plugin/plugin.json" },
	{ target: "copilot", manifest: "plugin.json" },
];

describe("the savvy-mcp launcher's fallback version", () => {
	let stubDir: string;

	beforeAll(() => {
		stubDir = mkdtempSync(join(tmpdir(), "start-mcp-"));
		const npx = join(stubDir, "npx");
		writeFileSync(npx, '#!/bin/sh\necho "$*"\n');
		chmodSync(npx, 0o755);
	});

	afterAll(() => {
		rmSync(stubDir, { recursive: true, force: true });
	});

	it("is safe to share: the plugin and @savvy-web/mcp are in one fixed group, at one version", () => {
		const { fixed } = readJson(join(repoRoot, ".changeset/config.json")) as { fixed: string[][] };
		const group = fixed.find((names) => names.includes("@savvy-web/ai-plugins"));
		expect(group).toContain("@savvy-web/mcp");
		expect(versionOf(join(pluginDir, "package.json"))).toBe(versionOf(join(repoRoot, "packages/mcp/package.json")));
	});

	it.each(targets)("is the built plugin manifest's version on $target", ({ target, manifest }) => {
		const root = join(pluginDir, "builds", target);
		// Started at the plugin root, where the library finds no project and goes straight to npx.
		const output = execFileSync("sh", [join(root, "bin/start-mcp.sh")], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			env: {
				PATH: `${stubDir}:/usr/bin:/bin`,
				HOME: stubDir,
				PLUGINFINITY_HOST: target,
				PLUGINFINITY_PLUGIN: "silk",
				PLUGINFINITY_LIB: join(root, "lib/pluginfinity"),
			},
		});
		expect(output.trim()).toBe(`--yes @savvy-web/mcp@${versionOf(join(root, manifest))}`);
	});
});
