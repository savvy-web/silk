import { describe, expect, it } from "@effect/vitest";
import { CheckRunRef } from "@effected/github";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import type { CloseOutcome, ScenarioHostShape } from "../src/host.js";
import { DeadlineExpired, HostError, ScenarioHost } from "../src/host.js";
import type { LoadedScenario } from "../src/load.js";
import { runIdFrom, runScenarios } from "../src/run.js";
import type { Phase } from "../src/scenario.js";

const PENDING: Phase = { _tag: "pending", reason: "later" };

const loaded = (
	name: string,
	repo: string,
	checks: Phase = { _tag: "active", expect: { checks: { "Savvy Web": "success" } } },
): LoadedScenario => {
	const [owner = "", repoName = ""] = repo.split("/");
	return {
		scenario: {
			name,
			repo,
			trigger: { _tag: "open-pr", title: `docs: ${name}`, commitMessage: `docs: ${name}` },
			phases: { checks, releasePr: PENDING, publish: PENDING, update: PENDING },
		},
		repository: { owner, name: repoName, fullName: repo, mainWrites: false },
		overlay: [{ path: "note.md", content: "x\n", mode: "100644" }],
		overlayAgain: [],
		directory: `/scenarios/${name}`,
	};
};

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const green = [
	new CheckRunRef({ id: 1, name: "Savvy Web", url: "", status: "completed", headSha: SHA, conclusion: "success" }),
];

const fakeHost = (log: Array<string>, over: Partial<ScenarioHostShape> = {}) =>
	Layer.succeed(
		ScenarioHost,
		ScenarioHost.of({
			commitToMain: () => Effect.die(new Error("no commit to main expected")),
			findRelease: () => Effect.die(new Error("no release expected")),
			awaitRelease: () => Effect.die(new Error("no release expected")),
			awaitNoRelease: () => Effect.die(new Error("no release expected")),
			pushAgain: (repo, input) =>
				Effect.sync(() => {
					log.push(`push ${repo.fullName} ${input.branch} ${input.message} signoff=${input.signoff}`);
					return { headSha: SHA2, before: [] };
				}),
			openRun: (repo, input) =>
				Effect.gen(function* () {
					log.push(`open ${repo.fullName} ${input.branch}`);
					yield* Effect.yieldNow;
					return { prNumber: 1, headSha: SHA };
				}),
			awaitChecks: (repo) =>
				Effect.gen(function* () {
					log.push(`await ${repo.fullName}`);
					yield* Effect.yieldNow;
					return { runs: green, late: [] };
				}),
			closeRun: (repo, _pr, branch) =>
				Effect.sync((): CloseOutcome => {
					log.push(`close ${repo.fullName} ${branch}`);
					return { prClosed: true, branchDeleted: true };
				}),
			...over,
		}),
	);

describe("runScenarios", () => {
	it.effect("reports pending phases without opening a PR when checks is pending", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios(
				[loaded("p", "savvy-web/silk-scenario-failures", { _tag: "pending", reason: "no check yet" })],
				"1",
			);
			expect(log).toEqual([]);
			expect(report.scenarios[0]?.phases.map((p) => p.status)).toEqual(["pending", "pending", "pending", "pending"]);
			expect(report.scenarios[0]?.cleanup).toBeUndefined();
			expect(report.pending).toBe(4);
			expect(report.failed).toBe(0);
		}).pipe(Effect.provide(fakeHost(log)));
	});

	it.effect("closes the PR and deletes the branch when the wait fails", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single")], "9");
			const checks = report.scenarios[0]?.phases[0];
			expect(checks?.status).toBe("fail");
			expect(checks?.reason).toContain("HostError");
			expect(log).toContain("close savvy-web/silk-scenario-single scenario/s/9");
			expect(report.scenarios[0]?.cleanup).toEqual({ prClosed: true, branchDeleted: true });
		}).pipe(
			Effect.provide(
				fakeHost(log, {
					awaitChecks: () => Effect.fail(new HostError({ step: "read the check runs", reason: "boom" })),
				}),
			),
		);
	});

	it.effect("cleans up after a deadline failure", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single")], "9");
			expect(report.scenarios[0]?.phases[0]?.reason).toContain("no result from the bot by 600s");
			expect(log.at(-1)).toBe("close savvy-web/silk-scenario-single scenario/s/9");
			expect(report.failed).toBe(1);
		}).pipe(
			Effect.provide(fakeHost(log, { awaitChecks: () => Effect.fail(new DeadlineExpired({ waitedSeconds: 600 })) })),
		);
	});

	it.effect("reports a cleanup failure without losing the phase verdict", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single")], "9");
			expect(report.scenarios[0]?.phases[0]?.status).toBe("pass");
			expect(report.scenarios[0]?.cleanup).toEqual({ prClosed: false, branchDeleted: true, error: "close #1: 403" });
			expect(report.failed).toBe(1);
		}).pipe(
			Effect.provide(
				fakeHost(log, {
					closeRun: () => Effect.succeed({ prClosed: false, branchDeleted: true, error: "close #1: 403" }),
				}),
			),
		);
	});

	it.effect("fails the scenario when opening the run fails, leaving cleanup to openRun", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single")], "9");
			expect(report.scenarios[0]?.phases[0]?.status).toBe("fail");
			expect(report.scenarios[0]?.phases[0]?.reason).toContain("open the pull request");
			expect(log).toEqual([]);
		}).pipe(
			Effect.provide(
				fakeHost(log, { openRun: () => Effect.fail(new HostError({ step: "open the pull request", reason: "422" })) }),
			),
		);
	});

	it.effect("serializes scenarios that share a repository", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			yield* runScenarios(
				[
					loaded("a", "savvy-web/silk-scenario-failures"),
					loaded("b", "savvy-web/silk-scenario-failures"),
					loaded("c", "savvy-web/silk-scenario-single"),
				],
				"1",
			);
			const failures = log.filter((line) => line.includes("failures"));
			expect(failures).toEqual([
				"open savvy-web/silk-scenario-failures scenario/a/1",
				"await savvy-web/silk-scenario-failures",
				"close savvy-web/silk-scenario-failures scenario/a/1",
				"open savvy-web/silk-scenario-failures scenario/b/1",
				"await savvy-web/silk-scenario-failures",
				"close savvy-web/silk-scenario-failures scenario/b/1",
			]);
			const singleOpen = log.indexOf("open savvy-web/silk-scenario-single scenario/c/1");
			expect(singleOpen).toBeGreaterThan(-1);
			expect(singleOpen).toBeLessThan(log.indexOf("close savvy-web/silk-scenario-failures scenario/a/1"));
		}).pipe(Effect.provide(fakeHost(log)));
	});

	it.effect("counts failed and pending", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios(
				[
					loaded("ok", "savvy-web/silk-scenario-single"),
					loaded("bad", "savvy-web/silk-scenario-private", {
						_tag: "active",
						expect: { checks: { "Savvy Web": "failure" } },
					}),
				],
				"1",
			);
			expect(report.failed).toBe(1);
			expect(report.pending).toBe(6);
			expect(report.runId).toBe("1");
		}).pipe(Effect.provide(fakeHost(log)));
	});
});

describe("the run marker", () => {
	it.effect("adds a file naming the run and the scenario to every run's overlay", () => {
		const overlays: Array<ReadonlyArray<unknown>> = [];
		return Effect.gen(function* () {
			yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single")], "9-1");
			expect(overlays).toEqual([
				[
					{ path: "note.md", content: "x\n", mode: "100644" },
					{ path: ".silk-scenario-run", content: "run: 9-1\nscenario: s\n", mode: "100644" },
				],
			]);
		}).pipe(
			Effect.provide(
				fakeHost([], {
					openRun: (_repo, input) =>
						Effect.sync(() => {
							overlays.push(input.overlay);
							return { prNumber: 1, headSha: SHA };
						}),
				}),
			),
		);
	});
});

describe("a second push", () => {
	const again = (first: "success" | "failure"): Phase => ({
		_tag: "active",
		expect: { checks: { "Savvy Web": first } },
		again: { commitMessage: "docs: again", expect: { checks: { "Savvy Web": "success" } } },
	});

	it.effect("is not run when the first commit fails, and the phase says so", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single", again("failure"))], "1");
			expect(report.scenarios[0]?.phases[0]?.status).toBe("fail");
			expect(report.scenarios[0]?.phases[0]?.again).toEqual({
				status: "not run",
				reason: "the first commit failed",
				expectations: [],
			});
			expect(log.filter((line) => line.startsWith("push"))).toEqual([]);
		}).pipe(Effect.provide(fakeHost(log)));
	});

	it.effect("is not run when the pull request cannot be opened", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single", again("success"))], "1");
			expect(report.scenarios[0]?.phases[0]?.again?.status).toBe("not run");
		}).pipe(
			Effect.provide(
				fakeHost(log, { openRun: () => Effect.fail(new HostError({ step: "open the pull request", reason: "422" })) }),
			),
		);
	});

	it.effect("fails the phase when it cannot be pushed, and still cleans up", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const report = yield* runScenarios([loaded("s", "savvy-web/silk-scenario-single", again("success"))], "1");
			const phase = report.scenarios[0]?.phases[0];
			expect(phase?.status).toBe("fail");
			expect(phase?.again?.status).toBe("fail");
			expect(phase?.again?.reason).toContain("point the branch");
			expect(report.failed).toBe(1);
			expect(log.at(-1)).toBe("close savvy-web/silk-scenario-single scenario/s/1");
		}).pipe(
			Effect.provide(
				fakeHost(log, { pushAgain: () => Effect.fail(new HostError({ step: "point the branch", reason: "422" })) }),
			),
		);
	});
});

describe("the second push's files", () => {
	it.effect("pushes the files-again/ overlay and nothing else, the run marker included", () => {
		const overlays: Array<ReadonlyArray<unknown>> = [];
		const overlayAgain = [{ path: "docs/note.md", content: "y\n", mode: "100644" as const }];
		const phase: Phase = {
			_tag: "active",
			expect: { checks: { "Savvy Web": "success" } },
			again: { commitMessage: "docs: again", expect: { checks: { "Savvy Web": "success" } } },
		};
		return Effect.gen(function* () {
			yield* runScenarios([{ ...loaded("s", "savvy-web/silk-scenario-single", phase), overlayAgain }], "1");
			expect(overlays).toEqual([overlayAgain]);
		}).pipe(
			Effect.provide(
				fakeHost([], {
					pushAgain: (_repo, input) =>
						Effect.sync(() => {
							overlays.push(input.overlay);
							return { headSha: SHA2, before: [] };
						}),
				}),
			),
		);
	});
});

describe("cleanup when judging does not finish", () => {
	const phase: Phase = {
		_tag: "active",
		expect: { checks: { "Savvy Web": "success" } },
		again: { commitMessage: "docs: again", expect: { checks: { "Savvy Web": "success" } } },
	};
	const scenarios = [loaded("s", "savvy-web/silk-scenario-single", phase)];
	const closes = (log: ReadonlyArray<string>) => log.filter((line) => line.startsWith("close"));
	const once = ["close savvy-web/silk-scenario-single scenario/s/1"];

	it.effect("closes the run once when the second push dies", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const exit = yield* Effect.exit(runScenarios(scenarios, "1"));
			expect(Exit.hasDies(exit)).toBe(true);
			expect(closes(log)).toEqual(once);
		}).pipe(Effect.provide(fakeHost(log, { pushAgain: () => Effect.die(new Error("bug")) })));
	});

	/** Interrupts the run once `stuck` has been reached, and says what was closed. */
	const interruptAt = (log: Array<string>, over: (stuck: Effect.Effect<never>) => Partial<ScenarioHostShape>) =>
		Effect.gen(function* () {
			const reached = yield* Deferred.make<void>();
			const stuck = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
			const fiber = yield* Effect.forkChild(
				runScenarios(scenarios, "1").pipe(Effect.provide(fakeHost(log, over(stuck)))),
			);
			yield* Deferred.await(reached);
			expect(closes(log)).toEqual([]);
			yield* Fiber.interrupt(fiber);
			expect(closes(log)).toEqual(once);
		});

	it.effect("closes the run once when interrupted during the second push", () =>
		interruptAt([], (stuck) => ({ pushAgain: () => stuck })),
	);

	it.effect("closes the run once when interrupted while waiting for the second commit's checks", () =>
		interruptAt([], (stuck) => ({
			awaitChecks: (_repo, headSha) => (headSha === SHA2 ? stuck : Effect.succeed({ runs: green, late: [] })),
		})),
	);
});

describe("runIdFrom", () => {
	it("joins the Actions run id and attempt so a re-run never reuses a branch", () => {
		expect(runIdFrom({ GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" }, 0)).toBe("123-2");
		expect(runIdFrom({ GITHUB_RUN_ID: "123" }, 0)).toBe("123-1");
		expect(runIdFrom({}, 1700000000000)).toBe("1700000000000");
	});
});
