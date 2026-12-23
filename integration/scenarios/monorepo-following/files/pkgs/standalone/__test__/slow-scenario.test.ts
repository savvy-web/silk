import { setTimeout } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { hello } from "../src/index.js";

// Long enough for the Silk scenario runner to see this shard running and push again.
const RUNNING_MS = 90_000;

describe("@savvy-web/standalone scenario", () => {
	it(
		"keeps its shard running",
		async () => {
			await setTimeout(RUNNING_MS);
			expect(hello()).toBe("Hello, from the standalone package!");
		},
		RUNNING_MS + 60_000,
	);
});
