import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Yaml } from "@effected/yaml";
import { Effect } from "effect";

// A workflow runs this action as `savvy-web/silk/action@<ref>`: GitHub reads action.yml from action/ and resolves its
// runs entries relative to that directory, so both must exist there.
const actionDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("action.yml", () => {
	it("action.yml's runs.main and runs.post exist relative to action/", () => {
		const manifest = Effect.runSync(Yaml.parse(readFileSync(join(actionDir, "action.yml"), "utf8"))) as {
			runs: { using: string; main: string; post: string };
		};
		expect(manifest.runs.using).toBe("node24");
		expect(existsSync(join(actionDir, manifest.runs.main))).toBe(true);
		expect(existsSync(join(actionDir, manifest.runs.post))).toBe(true);
	});
});
