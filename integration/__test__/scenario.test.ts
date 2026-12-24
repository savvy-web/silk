import { fileURLToPath } from "node:url";
import { NodeFileSystem } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { loadScenarios } from "../src/load.js";
import { RepositoryRefused, TEST_REPOSITORIES, resolveTestRepository } from "../src/repos.js";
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
				expect(repo).toEqual({
					owner: "savvy-web",
					name: "silk-integration",
					fullName: "savvy-web/silk-integration",
					mainWrites: false,
				});
			}
		}),
	);

	it.effect("marks only silk-scenario-single for commits to main", () =>
		Effect.gen(function* () {
			const marked: Array<string> = [];
			for (const input of TEST_REPOSITORIES) {
				if ((yield* resolveTestRepository(input)).mainWrites) marked.push(input);
			}
			expect(marked).toEqual(["savvy-web/silk-scenario-single"]);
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

describe("decodeScenario again", () => {
	const withAgain = (again: unknown) => ({
		...scenario,
		phases: { ...scenario.phases, checks: { ...scenario.phases.checks, again } },
	});

	it.effect("decodes a second push with its titles", () =>
		Effect.gen(function* () {
			const expectation = {
				checks: { "Savvy Web": "success" },
				titles: { Build: "Passed earlier" },
				notTitles: { DCO: "Passed earlier" },
			};
			const decoded = yield* decodeScenario(withAgain({ commitMessage: "docs: again", expect: expectation }));
			const checks = decoded.phases.checks;
			expect(checks._tag === "active" ? checks.again : undefined).toEqual({
				commitMessage: "docs: again",
				expect: expectation,
			});
		}),
	);

	it.effect("rejects a second push with no expectation or an unknown key", () =>
		Effect.gen(function* () {
			const bare = yield* Effect.exit(decodeScenario(withAgain({ commitMessage: "docs: again" })));
			expect(Exit.isFailure(bare)).toBe(true);
			const extra = yield* Effect.exit(
				decodeScenario(withAgain({ commitMessage: "docs: again", expect: { checks: {} }, deadline: 1 })),
			);
			expect(Exit.isFailure(extra)).toBe(true);
		}),
	);
});

describe("decodeScenario again while the first commit runs", () => {
	const expectation = { checks: { "Savvy Web": "success" } };
	const again = {
		commitMessage: "docs: again",
		whileRunning: ["Test 1"],
		expect: { ...expectation, sameRun: ["Test 1"] },
	};
	const withChecks = (checks: unknown) => ({ ...scenario, phases: { ...scenario.phases, checks } });
	const refused = (checks: unknown) =>
		decodeScenario(withChecks(checks)).pipe(
			Effect.exit,
			Effect.map((exit) => Exit.isFailure(exit)),
		);

	it.effect("decodes it with no expectation for the first commit", () =>
		Effect.gen(function* () {
			const decoded = yield* decodeScenario(withChecks({ _tag: "active", again }));
			expect(decoded.phases.checks).toEqual({ _tag: "active", again });
		}),
	);

	it.effect("refuses an expectation for the first commit, which would never be judged", () =>
		Effect.gen(function* () {
			expect(yield* refused({ _tag: "active", expect: expectation, again })).toBe(true);
		}),
	);

	it.effect("refuses sameRun without whileRunning", () =>
		Effect.gen(function* () {
			const after = { commitMessage: again.commitMessage, expect: again.expect };
			expect(yield* refused({ _tag: "active", expect: expectation, again: after })).toBe(true);
			expect(yield* refused({ _tag: "active", again: after })).toBe(true);
			// The control: the same phase without sameRun decodes.
			expect(yield* refused({ _tag: "active", expect: expectation, again: { ...after, expect: expectation } })).toBe(
				false,
			);
		}),
	);

	it.effect("refuses a first commit with neither an expectation nor checks to push over", () =>
		Effect.gen(function* () {
			expect(yield* refused({ _tag: "active" })).toBe(true);
			expect(yield* refused({ _tag: "active", again: { commitMessage: "x", expect: expectation } })).toBe(true);
		}),
	);

	it.effect("refuses an empty whileRunning or sameRun", () =>
		Effect.gen(function* () {
			expect(yield* refused({ _tag: "active", again: { ...again, whileRunning: [] } })).toBe(true);
			const empty = { ...again, expect: { ...expectation, sameRun: [] } };
			expect(yield* refused({ _tag: "active", again: empty })).toBe(true);
		}),
	);
});

describe("loadScenarios", () => {
	it.effect("fails a scenario whose overlay has the run marker's path", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(loadScenarios(FIXTURES, ["marker"]));
			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain(".silk-scenario-run");
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("fails a scenario whose repo is not allowlisted", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(loadScenarios(FIXTURES, ["refused"]));
			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("savvy-web/api");
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("reads the files-again/ overlay apart from files/", () =>
		Effect.gen(function* () {
			const [loaded] = yield* loadScenarios(FIXTURES, ["again-good"]);
			expect(loaded?.overlay).toEqual([{ path: "note.md", content: "# Scenario note\n", mode: "100644" }]);
			expect(loaded?.overlayAgain).toEqual([
				{ path: "note.md", content: "# Scenario note\n\nReworded.\n", mode: "100644" },
			]);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("fails a scenario whose files-again/ has the run marker's path", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(loadScenarios(FIXTURES, ["again-marker"]));
			expect(error._tag).toBe("ScenarioLoadError");
			expect(error.message).toContain("files-again/.silk-scenario-run is the runner's own file");
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("fails a scenario with files-again/ and no second push to use it", () =>
		Effect.gen(function* () {
			for (const name of ["again-unused", "again-pending"]) {
				const error = yield* Effect.flip(loadScenarios(FIXTURES, [name]));
				expect(error._tag, name).toBe("ScenarioLoadError");
				expect(error.message, name).toContain("files-again/ needs a checks phase with again");
			}
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("reads the files/ overlay with modes", () =>
		Effect.gen(function* () {
			const [loaded] = yield* loadScenarios(FIXTURES, ["good"]);
			expect(loaded?.repository.fullName).toBe("savvy-web/silk-scenario-single");
			expect(loaded?.overlayAgain).toEqual([]);
			const files = [...(loaded?.overlay ?? [])].sort((a, b) => a.path.localeCompare(b.path));
			expect(files).toEqual([
				{ path: "bin/run", content: "#!/bin/sh\necho ok\n", mode: "100755" },
				{ path: "note.md", content: "# Scenario note\n", mode: "100644" },
			]);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);
});

describe("decodeScenario push-main", () => {
	const BARE = { _tag: "active" } as const;
	const release = {
		...scenario,
		trigger: { _tag: "push-main", commitMessage: "fix: a", againMessage: "feat: b", removeMessage: "chore: c" },
		phases: {
			checks: scenario.phases.checks,
			releasePr: { _tag: "active", deadlineSeconds: 120 },
			publish: { _tag: "pending", reason: "later" },
			update: BARE,
			close: BARE,
		},
	};
	const refused = (input: unknown) => Effect.map(Effect.exit(decodeScenario(input)), Exit.isFailure);
	const withPhases = (base: typeof release | typeof scenario, over: Record<string, unknown>) => ({
		...base,
		phases: { ...base.phases, ...over },
	});

	it.effect("decodes the release phases, with close optional", () =>
		Effect.gen(function* () {
			const decoded = yield* decodeScenario(release);
			expect(decoded).toEqual(release);
			const { close: _, ...without } = release.phases;
			expect((yield* decodeScenario({ ...release, phases: without })).phases.close).toBeUndefined();
		}),
	);

	it.effect("refuses unknown keys in the trigger and in a release phase", () =>
		Effect.gen(function* () {
			expect(yield* refused({ ...release, trigger: { ...release.trigger, title: "x" } })).toBe(true);
			expect(yield* refused({ ...release, trigger: { ...release.trigger, signoff: false } })).toBe(true);
			expect(yield* refused(withPhases(release, { update: { ...BARE, extra: 1 } }))).toBe(true);
		}),
	);

	it.effect("refuses phases the trigger cannot drive", () =>
		Effect.gen(function* () {
			const expectation = { checks: {} };
			const again = { commitMessage: "x", expect: expectation };
			for (const over of [
				{ checks: { _tag: "pending", reason: "later" } },
				{ checks: { ...scenario.phases.checks, again } },
				{ checks: BARE },
				{ releasePr: { _tag: "pending", reason: "later" } },
				{ releasePr: { _tag: "active", expect: expectation } },
				{ publish: BARE },
				{ update: { _tag: "pending", reason: "later" } },
				{ close: { _tag: "pending", reason: "later" } },
			]) {
				expect(yield* refused(withPhases(release, over)), JSON.stringify(over)).toBe(true);
			}
		}),
	);

	it.effect("refuses a release phase on a pull-request scenario", () =>
		Effect.gen(function* () {
			for (const over of [{ releasePr: BARE }, { update: BARE }, { publish: BARE }, { close: BARE }]) {
				expect(yield* refused(withPhases(scenario, over)), JSON.stringify(over)).toBe(true);
			}
		}),
	);
});

describe("loadScenarios push-main", () => {
	const failure = (name: string) => Effect.flip(loadScenarios(FIXTURES, [name]));

	it.effect("loads the two changesets", () =>
		Effect.gen(function* () {
			const [loaded] = yield* loadScenarios(FIXTURES, ["release-good"]);
			expect(loaded?.overlay.map((file) => file.path)).toEqual([".changeset/scenario-a.md"]);
			expect(loaded?.overlayAgain.map((file) => file.path)).toEqual([".changeset/scenario-b.md"]);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("refuses a repository not marked for commits to main", () =>
		Effect.gen(function* () {
			expect((yield* failure("release-repo")).message).toContain(
				"savvy-web/silk-integration is not marked for commits to main",
			);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);

	it.effect("refuses a file that is not a scenario changeset, and a missing second changeset", () =>
		Effect.gen(function* () {
			expect((yield* failure("release-path")).message).toContain(
				"files-again/note.md is not a .changeset/scenario-*.md file",
			);
			expect((yield* failure("release-one")).message).toContain("needs a changeset in files/ and in files-again/");
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);
});
