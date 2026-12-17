import { fileURLToPath } from "node:url";
import { NodeFileSystem } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { loadScenarios } from "../src/load.js";

const SCENARIOS = fileURLToPath(new URL("../scenarios", import.meta.url));

describe("the committed scenarios", () => {
	it.effect("every scenario decodes and names an allowlisted repository", () =>
		Effect.gen(function* () {
			const loaded = yield* loadScenarios(SCENARIOS);
			expect(loaded.map((l) => l.scenario.name)).toEqual([
				"failures-build",
				"failures-changeset",
				"failures-signoff",
				"failures-title",
				"monorepo-green",
				"private-green",
				"single-green",
			]);
			for (const l of loaded) {
				expect(l.scenario.name, l.directory).toBe(l.directory.split("/").at(-1));
				expect(l.overlay.length, l.scenario.name).toBeGreaterThan(0);
				for (const phase of ["releasePr", "publish", "update"] as const) {
					expect(l.scenario.phases[phase]._tag, `${l.scenario.name} ${phase}`).toBe("pending");
				}
			}
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);
});
