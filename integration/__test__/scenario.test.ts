import { fileURLToPath } from "node:url";
import { NodeFileSystem } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { loadScenarios } from "../src/load.js";
import { RepositoryRefused, resolveTestRepository } from "../src/repos.js";
import { decodeScenario } from "../src/scenario.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/scenarios", import.meta.url));

const scenario = {
	name: "s",
	repo: "savvy-web/silk-scenario-single",
	trigger: { _tag: "open-pr", title: "docs: x", commitMessage: "docs: x" },
	phases: {
		checks: { _tag: "active", expect: { checks: { "Savvy Web": "success" } } },
		releasePr: { _tag: "pending", reason: "later" },
		publish: { _tag: "pending", reason: "later" },
		update: { _tag: "pending", reason: "later" },
	},
};

describe("resolveTestRepository", () => {
	it.effect("refuses repositories outside the allowlist in any spelling", () =>
		Effect.gen(function* () {
			for (const input of [
				"savvy-web/silk",
				"savvy-web/api",
				"https://github.com/savvy-web/silk-integration",
				"savvy-web/silk-integration.git",
				" savvy-web/silk-integration",
				"SAVVY-WEB/SILK-INTEGRATION/extra",
				"other/silk-integration",
			]) {
				const exit = yield* Effect.exit(resolveTestRepository(input));
				expect(Exit.isFailure(exit), input).toBe(true);
				if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("RepositoryRefused");
			}
			for (const input of ["savvy-web/silk-integration", "Savvy-Web/Silk-Integration"]) {
				const repo = yield* resolveTestRepository(input);
				expect(repo).toEqual({ owner: "savvy-web", name: "silk-integration", fullName: "savvy-web/silk-integration" });
			}
		}),
	);

	it("names the refused input", () => {
		expect(new RepositoryRefused({ input: "savvy-web/api" }).message).toContain("savvy-web/api");
	});
});

describe("decodeScenario", () => {
	it.effect("decodes a scenario with pending phases", () =>
		Effect.gen(function* () {
			const decoded = yield* decodeScenario(scenario);
			expect(decoded.phases.checks._tag).toBe("active");
			expect(decoded.phases.publish._tag).toBe("pending");
		}),
	);

	it.effect("rejects unknown keys and a non-positive deadline", () =>
		Effect.gen(function* () {
			const extra = yield* Effect.exit(decodeScenario({ ...scenario, extra: true }));
			expect(Exit.isFailure(extra)).toBe(true);
			const zero = yield* Effect.exit(
				decodeScenario({
					...scenario,
					phases: { ...scenario.phases, checks: { ...scenario.phases.checks, deadlineSeconds: 0 } },
				}),
			);
			expect(Exit.isFailure(zero)).toBe(true);
		}),
	);
});

describe("loadScenarios", () => {
	it.effect("fails a scenario whose repo is not allowlisted", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(loadScenarios(FIXTURES, ["refused"]));
			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("savvy-web/api");
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("reads the files/ overlay with modes", () =>
		Effect.gen(function* () {
			const [loaded] = yield* loadScenarios(FIXTURES, ["good"]);
			expect(loaded?.repository.fullName).toBe("savvy-web/silk-scenario-single");
			const files = [...(loaded?.overlay ?? [])].sort((a, b) => a.path.localeCompare(b.path));
			expect(files).toEqual([
				{ path: "bin/run.sh", content: "#!/bin/sh\necho ok\n", mode: "100755" },
				{ path: "note.md", content: "# Scenario note\n", mode: "100644" },
			]);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);
});
