import { describe, expect, it } from "@effect/vitest";
import type { FileChange } from "@effected/github";
import { CheckRun, CheckRunRef, GitBranch, GitCommit, PullRequest } from "@effected/github";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { DeadlineExpired, HostError, ScenarioHost } from "../src/host.js";
import type { LoadedScenario } from "../src/load.js";
import { renderMarkdown } from "../src/report.js";
import type { TestRepository } from "../src/repos.js";
import { runScenarios } from "../src/run.js";

const REPO: TestRepository = {
	owner: "savvy-web",
	name: "silk-scenario-single",
	fullName: "savvy-web/silk-scenario-single",
};
const MAIN_SHA = "m".repeat(40);
const MAIN_TREE = "t".repeat(40);
const NEW_SHA = "c".repeat(40);
const SIGNOFF = "Signed-off-by: silk-runner[bot] <1+silk-runner[bot]@users.noreply.github.com>";
const BOT_APP_ID = 42;

interface Calls {
	readonly log: Array<string>;
	trees: Array<{ changes: ReadonlyArray<FileChange>; baseTree?: string | undefined }>;
	commits: Array<{ message: string; tree: string; parents: ReadonlyArray<string> }>;
	upserts: Array<[string, string]>;
	listOptions: Array<unknown>;
}

const runRef = (name: string, status: "completed" | "in_progress", conclusion: "success" | null, id: number) =>
	new CheckRunRef({ id, name, url: "", status, headSha: NEW_SHA, conclusion });

const doubles = (calls: Calls, listAnswer: () => ReadonlyArray<CheckRunRef>) =>
	Layer.mergeAll(
		GitBranch.layerTest({
			sha: (name) =>
				Effect.sync(() => {
					calls.log.push(`sha ${name}`);
					return MAIN_SHA;
				}),
			upsert: (name, sha) =>
				Effect.sync(() => {
					calls.log.push(`upsert ${name}`);
					calls.upserts.push([name, sha]);
					return "created" as never;
				}),
			delete: (name) => Effect.sync(() => void calls.log.push(`delete ${name}`)),
		}),
		GitCommit.layerTest({
			get: (sha) => Effect.sync(() => ({ sha, treeSha: MAIN_TREE, parents: [] }) as never),
			createTree: (options) =>
				Effect.sync(() => {
					calls.log.push("createTree");
					calls.trees.push(options);
					return "n".repeat(40);
				}),
			createCommit: (options) =>
				Effect.sync(() => {
					calls.log.push("createCommit");
					calls.commits.push(options);
					return NEW_SHA;
				}),
		}),
		PullRequest.layerTest({
			create: (input) =>
				Effect.sync(() => {
					calls.log.push(`pr ${input.head}`);
					return { number: 7 } as never;
				}),
			update: ((number: number, patch: { state?: string }) =>
				Effect.sync(() => {
					calls.log.push(`pr-update ${number} ${patch.state}`);
					return { number } as never;
				})) as never,
		}),
		CheckRun.layerTest({
			list: (_ref, options) =>
				Effect.sync(() => {
					calls.listOptions.push(options);
					return listAnswer();
				}),
		}),
	);

const never = () => false;

const host = (calls: Calls, listAnswer: () => ReadonlyArray<CheckRunRef> = () => []) =>
	ScenarioHost.layer({ botAppId: BOT_APP_ID, signoff: SIGNOFF, pollInterval: "15 seconds" }).pipe(
		Layer.provide(doubles(calls, listAnswer)),
	);

const fresh = (): Calls => ({ log: [], trees: [], commits: [], upserts: [], listOptions: [] });

const input = (signoff: boolean) => ({
	branch: "scenario/single-green/1",
	title: "docs: add a scenario note",
	message: "docs: add a scenario note",
	overlay: [{ path: "notes/scenario.md", content: "# Note\n", mode: "100644" as const }],
	signoff,
});

describe("ScenarioHost.openRun", () => {
	it.effect("builds one commit on main and points the branch at it once", () => {
		const calls = fresh();
		return Effect.gen(function* () {
			const result = yield* (yield* ScenarioHost).openRun(REPO, input(true));
			expect(result).toEqual({ prNumber: 7, headSha: NEW_SHA });
			expect(calls.upserts).toEqual([["scenario/single-green/1", NEW_SHA]]);
			expect(calls.trees[0]?.baseTree).toBe(MAIN_TREE);
			expect(calls.commits[0]?.parents).toEqual([MAIN_SHA]);
			expect(calls.log.indexOf("createCommit")).toBeLessThan(calls.log.indexOf("upsert scenario/single-green/1"));
			expect(calls.log.indexOf("upsert scenario/single-green/1")).toBeLessThan(
				calls.log.indexOf("pr scenario/single-green/1"),
			);
		}).pipe(Effect.provide(host(calls)));
	});

	it.effect("appends the sign-off trailer unless signoff is false", () => {
		const calls = fresh();
		return Effect.gen(function* () {
			const h = yield* ScenarioHost;
			yield* h.openRun(REPO, input(true));
			yield* h.openRun(REPO, input(false));
			expect(calls.commits[0]?.message).toBe(`docs: add a scenario note\n\n${SIGNOFF}`);
			expect(calls.commits[1]?.message).toBe("docs: add a scenario note");
		}).pipe(Effect.provide(host(calls)));
	});
});

describe("ScenarioHost.awaitChecks", () => {
	it.effect("returns the bot runs once Savvy Web completes", () => {
		const calls = fresh();
		let polls = 0;
		const answer = () => {
			polls++;
			return polls < 3
				? [runRef("Savvy Web", "in_progress", null, 1)]
				: [runRef("Savvy Web", "completed", "success", 2), runRef("DCO", "completed", "success", 3)];
		};
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild((yield* ScenarioHost).awaitChecks(REPO, NEW_SHA, "600 seconds", never));
			yield* TestClock.adjust("30 seconds");
			const { runs } = yield* Fiber.join(fiber);
			expect(runs.map((r) => r.name).sort()).toEqual(["DCO", "Savvy Web"]);
			expect(calls.listOptions[0]).toEqual({ appId: BOT_APP_ID, filter: "all" });
		}).pipe(Effect.provide(host(calls, answer)));
	});

	it.effect("waits for the bot's other checks to complete after Savvy Web does", () => {
		const calls = fresh();
		let polls = 0;
		const answer = () => {
			polls++;
			return [
				runRef("Savvy Web", "completed", "success", 2),
				polls < 2 ? runRef("Markdown", "in_progress", null, 3) : runRef("Markdown", "completed", "success", 3),
			];
		};
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild((yield* ScenarioHost).awaitChecks(REPO, NEW_SHA, "600 seconds", never));
			yield* TestClock.adjust("15 seconds");
			const { runs } = yield* Fiber.join(fiber);
			expect(runs.find((r) => r.name === "Markdown")?.status).toBe("completed");
			expect(polls).toBe(2);
		}).pipe(Effect.provide(host(calls, answer)));
	});

	it.effect("stops waiting for a check that never completes once the settle window passes", () => {
		const calls = fresh();
		let polls = 0;
		const answer = () => {
			polls++;
			return [runRef("Savvy Web", "completed", "success", 2), runRef("Markdown", "in_progress", null, 3)];
		};
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild((yield* ScenarioHost).awaitChecks(REPO, NEW_SHA, "600 seconds", never));
			yield* TestClock.adjust("60 seconds");
			const { runs } = yield* Fiber.join(fiber);
			expect(runs.find((r) => r.name === "Markdown")?.status).toBe("in_progress");
			expect(polls).toBeLessThanOrEqual(4);
		}).pipe(Effect.provide(host(calls, answer)));
	});

	it.effect("fails at the deadline when Savvy Web never completes", () => {
		const calls = fresh();
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild((yield* ScenarioHost).awaitChecks(REPO, NEW_SHA, "600 seconds", never));
			yield* TestClock.adjust("601 seconds");
			const exit = yield* Fiber.await(fiber);
			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("DeadlineExpired");
			expect(new DeadlineExpired({ waitedSeconds: 600 }).message).toContain("no result from the bot by");
		}).pipe(Effect.provide(host(calls, () => [runRef("Savvy Web", "in_progress", null, 1)])));
	});
});

describe("the extra wait for a check that is not completed", () => {
	const PENDING = { _tag: "pending", reason: "later" } as const;
	const scenario = (deadlineSeconds: number): LoadedScenario => ({
		scenario: {
			name: "single-green",
			repo: REPO.fullName,
			trigger: { _tag: "open-pr", title: "docs: x", commitMessage: "docs: x" },
			phases: {
				checks: {
					_tag: "active",
					expect: { checks: { "Savvy Web": "success", Markdown: "success", DCO: "success" } },
					deadlineSeconds,
				},
				releasePr: PENDING,
				publish: PENDING,
				update: PENDING,
			},
		},
		repository: REPO,
		overlay: [],
		directory: "/scenarios/single-green",
	});

	const done = (name: string, id: number, conclusion: "success" | "failure" = "success") =>
		new CheckRunRef({ id, name, url: "", status: "completed", headSha: NEW_SHA, conclusion });
	const open = (name: string, id: number) => runRef(name, "in_progress", null, id);

	/** Runs the scenario against `answer`, which is given the number of the read: read n is at 15(n-1) seconds. */
	const judge = (answer: (read: number) => ReadonlyArray<CheckRunRef>, deadlineSeconds = 600) => {
		const calls = fresh();
		let reads = 0;
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(runScenarios([scenario(deadlineSeconds)], "1"));
			yield* TestClock.adjust("700 seconds");
			const report = yield* Fiber.join(fiber);
			return { reads, phase: report.scenarios[0]?.phases[0], markdown: renderMarkdown(report) };
		}).pipe(Effect.provide(host(calls, () => answer(++reads))));
	};

	it.effect("passes a check that completes inside the extra time, and says how long it took", () =>
		Effect.gen(function* () {
			const { reads, phase, markdown } = yield* judge((read) => [
				done("Savvy Web", 1),
				done("DCO", 2),
				read < 6 ? open("Markdown", 3) : done("Markdown", 3),
			]);
			expect(phase?.status).toBe("pass");
			expect(reads).toBe(6);
			expect(markdown).toContain(
				"| checks | DCO | success | success | ✅ |\n\n- checks: Markdown needed extra time, completed 75s after Savvy Web\n",
			);
		}),
	);

	it.effect("fails a check that never completes once the extra time is over", () =>
		Effect.gen(function* () {
			const { reads, phase, markdown } = yield* judge(() => [
				done("Savvy Web", 1),
				done("DCO", 2),
				open("Markdown", 3),
			]);
			expect(phase?.status).toBe("fail");
			expect(reads).toBe(9);
			expect(markdown).toContain("| checks | Markdown | success | in_progress | ❌ |");
			expect(markdown).toContain("- checks: Markdown needed extra time, still not completed 120s after Savvy Web\n");
		}),
	);

	it.effect("judges at once a check that completed with the wrong conclusion", () =>
		Effect.gen(function* () {
			const { reads, phase, markdown } = yield* judge(() => [
				done("Savvy Web", 1),
				done("DCO", 2),
				done("Markdown", 3, "failure"),
			]);
			expect(phase?.status).toBe("fail");
			expect(reads).toBe(1);
			expect(markdown).not.toContain("extra time");
		}),
	);

	it.effect("gives no extra time when a wrong conclusion comes with an open check", () =>
		Effect.gen(function* () {
			const { reads, markdown } = yield* judge(() => [
				done("Savvy Web", 1),
				done("DCO", 2, "failure"),
				open("Markdown", 3),
			]);
			expect(reads).toBe(3);
			expect(markdown).not.toContain("extra time");
		}),
	);

	it.effect("stops the extra time when the open check completes wrong while another stays open", () =>
		Effect.gen(function* () {
			const { reads, markdown } = yield* judge((read) => [
				done("Savvy Web", 1),
				open("DCO", 2),
				read < 5 ? open("Markdown", 3) : done("Markdown", 3, "failure"),
			]);
			expect(reads).toBe(5);
			expect(markdown).toContain("- checks: Markdown needed extra time, completed 60s after Savvy Web\n");
			expect(markdown).toContain(
				"- checks: DCO needed extra time, still not completed 60s after Savvy Web, when the run stopped waiting before its extra time was up\n",
			);
		}),
	);

	it.effect("does not report a check as completed once it is put back to in progress", () =>
		Effect.gen(function* () {
			const { markdown } = yield* judge((read) => [
				done("Savvy Web", 1),
				open("DCO", 2),
				read === 4 ? done("Markdown", 3) : open("Markdown", 3),
			]);
			expect(markdown).toContain("- checks: Markdown needed extra time, still not completed 120s after Savvy Web");
		}),
	);

	it.effect("gives no extra time for an open check the scenario does not expect", () =>
		Effect.gen(function* () {
			const { reads, phase, markdown } = yield* judge(() => [
				done("Savvy Web", 1),
				done("DCO", 2),
				done("Markdown", 3),
				open("Surprise", 4),
			]);
			expect(phase?.status).toBe("fail");
			expect(reads).toBe(3);
			expect(markdown).not.toContain("extra time");
		}),
	);

	it.effect("reports Savvy Web being put back to in progress and completing again", () =>
		Effect.gen(function* () {
			const { phase, markdown } = yield* judge((read) => [
				read === 2 ? open("Savvy Web", 1) : done("Savvy Web", 1),
				done("Markdown", 3),
				read === 1 ? open("DCO", 2) : done("DCO", 2),
			]);
			expect(phase?.status).toBe("pass");
			expect(markdown).toContain(
				"- checks: Savvy Web was reopened after completing, completed again 30s after it first completed\n",
			);
		}),
	);

	it.effect("says Savvy Web was reopened, not that the bot never answered, when it is still open at the deadline", () =>
		Effect.gen(function* () {
			const { reads, phase, markdown } = yield* judge(
				(read) => [read === 1 ? done("Savvy Web", 1) : open("Savvy Web", 1), done("Markdown", 3), open("DCO", 2)],
				60,
			);
			expect(phase?.status).toBe("fail");
			expect(reads).toBe(5);
			expect(markdown).not.toContain("no result from the bot");
			expect(markdown).toContain("| checks | Savvy Web | success | in_progress | ❌ |");
			expect(markdown).toContain(
				"- checks: Savvy Web was reopened after completing, still not completed 60s after it first completed\n",
			);
		}),
	);

	it.effect("gives no extra time for a missing check", () =>
		Effect.gen(function* () {
			const { reads, phase } = yield* judge(() => [done("Savvy Web", 1), open("Markdown", 3)]);
			expect(phase?.status).toBe("fail");
			expect(reads).toBe(3);
		}),
	);

	it.effect("takes no extra time and adds no note when every check is complete at once", () =>
		Effect.gen(function* () {
			const { reads, phase, markdown } = yield* judge(() => [
				done("Savvy Web", 1),
				done("DCO", 2),
				done("Markdown", 3),
			]);
			expect(phase?.status).toBe("pass");
			expect(reads).toBe(1);
			expect(markdown).not.toContain("extra time");
		}),
	);

	it.effect("judges the checks, not the deadline, once Savvy Web has completed", () =>
		Effect.gen(function* () {
			const { reads, phase } = yield* judge(
				(read) => [done("Savvy Web", 1), done("DCO", 2), read < 6 ? open("Markdown", 3) : done("Markdown", 3)],
				60,
			);
			expect(phase?.status).toBe("pass");
			expect(reads).toBe(6);
		}),
	);
});

describe("ScenarioHost failures", () => {
	const layerWith = (
		log: Array<string>,
		create: () => Effect.Effect<never, unknown>,
		list: () => Effect.Effect<ReadonlyArray<CheckRunRef>, never>,
	) =>
		ScenarioHost.layer({ botAppId: BOT_APP_ID, signoff: SIGNOFF, pollInterval: "15 seconds" }).pipe(
			Layer.provide(
				Layer.mergeAll(
					GitBranch.layerTest({
						sha: () => Effect.succeed(MAIN_SHA),
						upsert: (name) =>
							Effect.sync(() => {
								log.push(`upsert ${name}`);
								return "created" as never;
							}),
						delete: (name) => Effect.sync(() => void log.push(`delete ${name}`)),
					}),
					GitCommit.layerTest({
						get: (sha) => Effect.succeed({ sha, treeSha: MAIN_TREE, parents: [] } as never),
						createTree: () => Effect.succeed("n".repeat(40)),
						createCommit: () => Effect.succeed(NEW_SHA),
					}),
					PullRequest.layerTest({ create: create as never }),
					CheckRun.layerTest({ list: list as never }),
				),
			),
		);

	it.effect("deletes the run branch when opening the pull request fails", () => {
		const log: Array<string> = [];
		return Effect.gen(function* () {
			const exit = yield* Effect.exit((yield* ScenarioHost).openRun(REPO, input(true)));
			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("open the pull request");
			expect(log).toEqual(["upsert scenario/single-green/1", "delete scenario/single-green/1"]);
		}).pipe(
			Effect.provide(
				layerWith(
					log,
					() => Effect.fail(new HostError({ step: "x", reason: "422" })),
					() => Effect.succeed([]),
				),
			),
		);
	});

	it.effect("rides out one failed read of the check runs", () => {
		const log: Array<string> = [];
		let reads = 0;
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild((yield* ScenarioHost).awaitChecks(REPO, NEW_SHA, "600 seconds", never));
			yield* TestClock.adjust("10 seconds");
			const { runs } = yield* Fiber.join(fiber);
			expect(runs.map((r) => r.name)).toEqual(["Savvy Web"]);
			expect(reads).toBe(2);
		}).pipe(
			Effect.provide(
				layerWith(
					log,
					() => Effect.die("unused"),
					() =>
						Effect.suspend(() => {
							reads++;
							return reads === 1
								? (Effect.fail(new HostError({ step: "list", reason: "502" })) as never)
								: Effect.succeed([runRef("Savvy Web", "completed", "success", 1)]);
						}),
				),
			),
		);
	});
});

describe("ScenarioHost.closeRun", () => {
	it.effect("closeRun closes the PR and deletes the branch", () => {
		const calls = fresh();
		return Effect.gen(function* () {
			const outcome = yield* (yield* ScenarioHost).closeRun(REPO, 7, "scenario/single-green/1");
			expect(outcome).toEqual({ prClosed: true, branchDeleted: true });
			expect(calls.log).toEqual(["pr-update 7 closed", "delete scenario/single-green/1"]);
		}).pipe(Effect.provide(host(calls)));
	});
});
