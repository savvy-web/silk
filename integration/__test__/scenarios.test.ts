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
				"monorepo-following",
				"monorepo-green",
				"monorepo-ignored",
				"monorepo-reuse",
				"private-green",
				"single-green",
				"single-release",
			]);
			for (const l of loaded) {
				expect(l.scenario.name, l.directory).toBe(l.directory.split("/").at(-1));
				expect(l.overlay.length, l.scenario.name).toBeGreaterThan(0);
				if (l.scenario.trigger._tag === "push-main") continue;
				for (const phase of ["releasePr", "publish", "update"] as const) {
					expect(l.scenario.phases[phase]._tag, `${l.scenario.name} ${phase}`).toBe("pending");
				}
			}
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("single-release commits a patch, then a minor, and judges every release phase", () =>
		Effect.gen(function* () {
			const [loaded] = yield* loadScenarios(SCENARIOS, ["single-release"]);
			expect(loaded?.scenario.trigger._tag).toBe("push-main");
			expect(loaded?.repository.fullName).toBe("savvy-web/silk-scenario-single");
			const frontmatter = (content: string | undefined) => content?.split("\n").slice(0, 3);
			const bumped = (level: string) => ["---", `"@savvy-web/silk-scenario-single": ${level}`, "---"];
			expect(loaded?.overlay.map((file) => file.path)).toEqual([".changeset/scenario-first.md"]);
			expect(frontmatter(loaded?.overlay[0]?.content)).toEqual(bumped("patch"));
			expect(loaded?.overlayAgain.map((file) => file.path)).toEqual([".changeset/scenario-second.md"]);
			// The minor changes the release pull request's title, so the update is told from the opening.
			expect(frontmatter(loaded?.overlayAgain[0]?.content)).toEqual(bumped("minor"));
			const phases = loaded?.scenario.phases;
			expect([phases?.releasePr._tag, phases?.update._tag, phases?.close?._tag, phases?.publish._tag]).toEqual([
				"active",
				"active",
				"active",
				"pending",
			]);
			const checks = phases?.checks;
			if (checks?._tag !== "active" || !("expect" in checks)) return expect.fail("checks must be active");
			expect(checks.expect.checks).toEqual({
				Markdown: "success",
				"Code Quality": "success",
				Build: "success",
				"pnpm run ci:version": "success",
				"Release Pull Request": "success",
				"Savvy Web": "success",
			});
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("monorepo-reuse expects only the second push to reuse the build and test lanes, and never Quality", () =>
		Effect.gen(function* () {
			const [green, reuse] = yield* loadScenarios(SCENARIOS, ["monorepo-green", "monorepo-reuse"]);
			const checks = reuse?.scenario.phases.checks;
			const base = green?.scenario.phases.checks;
			if (checks?._tag !== "active" || base?._tag !== "active") return expect.fail("checks must be active");
			if (!("expect" in checks) || !("expect" in base)) return expect.fail("both must judge their first commit");
			expect(reuse?.repository.fullName).toBe("savvy-web/silk-integration");
			const reused = { Build: "Passed earlier", "Test 1": "Passed earlier", "Test 2": "Passed earlier" };
			expect(checks.expect).toEqual({ ...base.expect, notTitles: reused });
			expect(checks.again?.expect.checks).toEqual(base.expect.checks);
			expect(checks.again?.expect.titles).toEqual(reused);
			expect(checks.again?.expect.notTitles).toEqual({
				"PR Title": "Passed earlier",
				"Conventional Commits": "Passed earlier",
				DCO: "Passed earlier",
				Markdown: "Passed earlier",
				"Code Quality": "Passed earlier",
			});
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("monorepo-ignored expects what monorepo-reuse does while its second commit changes ignored Markdown", () =>
		Effect.gen(function* () {
			const [ignored, reuse] = yield* loadScenarios(SCENARIOS, ["monorepo-ignored", "monorepo-reuse"]);
			const checks = ignored?.scenario.phases.checks;
			const base = reuse?.scenario.phases.checks;
			if (checks?._tag !== "active" || base?._tag !== "active") return expect.fail("checks must be active");
			if (!("expect" in checks) || !("expect" in base)) return expect.fail("both must judge their first commit");
			expect(ignored?.repository.fullName).toBe("savvy-web/silk-integration");
			expect(checks.expect).toEqual(base.expect);
			expect(checks.again?.expect).toEqual(base.again?.expect);
			// The repository's recipe ignores `docs/**`: anything else here would make every lane run again.
			expect(ignored?.overlayAgain.map((file) => file.path)).toEqual(["docs/scenario.md"]);
			expect(ignored?.overlay.map((file) => file.path)).toEqual(["docs/scenario.md"]);
			expect(ignored?.overlayAgain[0]?.content).not.toBe(ignored?.overlay[0]?.content);
			expect(reuse?.overlayAgain).toEqual([]);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("monorepo-following pushes ignored Markdown while both test shards run, and they are followed", () =>
		Effect.gen(function* () {
			const [following, green] = yield* loadScenarios(SCENARIOS, ["monorepo-following", "monorepo-green"]);
			const checks = following?.scenario.phases.checks;
			const base = green?.scenario.phases.checks;
			if (checks?._tag !== "active" || "expect" in checks) return expect.fail("the first commit is superseded");
			if (base?._tag !== "active" || !("expect" in base)) return expect.fail("monorepo-green judges its commit");
			const shards = ["Test 1", "Test 2"];
			expect(following?.repository.fullName).toBe("savvy-web/silk-integration");
			expect(checks.again.whileRunning).toEqual(shards);
			expect(checks.again.expect).toEqual({
				checks: base.expect.checks,
				notTitles: { "Test 1": "Passed earlier", "Test 2": "Passed earlier" },
				sameRun: shards,
			});
			expect(following?.overlayAgain.map((file) => file.path)).toEqual(["docs/scenario.md"]);
			expect(following?.overlay.map((file) => file.path)).toEqual([
				"docs/scenario.md",
				"pkgs/orphan/__test__/slow-scenario-1646.test.ts",
				"pkgs/standalone/__test__/slow-scenario-319.test.ts",
			]);
			const before = following?.overlay.find((file) => file.path === "docs/scenario.md");
			expect(following?.overlayAgain[0]?.content).not.toBe(before?.content);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);
});
