import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Yaml } from "@effected/yaml";
import { Effect } from "effect";

// A workflow runs this action as `savvy-web/silk@<ref>`: GitHub reads action.yml from the repository root and resolves
// its runs entries relative to the root, so action.yml lives there and points into action/dist.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("action.yml", () => {
	it("sits at the repository root, with runs.main and runs.post resolving into action/dist", () => {
		const manifest = Effect.runSync(Yaml.parse(readFileSync(join(repoRoot, "action.yml"), "utf8"))) as {
			runs: { using: string; main: string; post: string };
		};
		expect(manifest.runs.using).toBe("node24");
		expect(manifest.runs.main).toBe("action/dist/main.js");
		expect(manifest.runs.post).toBe("action/dist/post.js");
		expect(existsSync(join(repoRoot, manifest.runs.main))).toBe(true);
		expect(existsSync(join(repoRoot, manifest.runs.post))).toBe(true);
	});

	it("leaves no second manifest under action/", () => {
		expect(existsSync(join(repoRoot, "action", "action.yml"))).toBe(false);
	});
});
