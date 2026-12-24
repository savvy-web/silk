import { describe, expect, it } from "@effect/vitest";
import type { FileChange } from "@effected/github";
import {
	CheckRun,
	CheckRunRef,
	FileContent,
	FileDeletion,
	GitBranch,
	GitCommit,
	GitHubClient,
	GitHubContent,
	GitHubError,
	PullRequest,
	PullRequestInfo,
	ReportedCheckRunOutput,
} from "@effected/github";
import { Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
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
	mainWrites: true,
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
		GitHubClient.layerTest(),
		GitHubContent.layerTest(),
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
		repository: { ...REPO, mainWrites: false },
		overlay: [],
		overlayAgain: [],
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

describe("a second push", () => {
	const SECOND_SHA = "d".repeat(40);
	const PENDING = { _tag: "pending", reason: "later" } as const;
	const FIRST_TREE = "n".repeat(40);
	const SECOND_TREE = "s".repeat(40);
	const scenario = (signoff: boolean, overlayAgain: LoadedScenario["overlayAgain"]): LoadedScenario => ({
		scenario: {
			name: "monorepo-reuse",
			repo: REPO.fullName,
			trigger: { _tag: "open-pr", title: "docs: x", commitMessage: "docs: x", signoff },
			phases: {
				checks: {
					_tag: "active",
					expect: { checks: { "Savvy Web": "success", Build: "success" } },
					again: {
						commitMessage: "docs: again",
						expect: {
							checks: { "Savvy Web": "success", Build: "success" },
							titles: { Build: "Passed earlier" },
						},
					},
				},
				releasePr: PENDING,
				publish: PENDING,
				update: PENDING,
			},
		},
		repository: { ...REPO, mainWrites: false },
		overlay: [],
		overlayAgain,
		directory: "/scenarios/monorepo-reuse",
	});

	const checksOn = (headSha: string, title: string) =>
		["Savvy Web", "Build"].map(
			(name, index) =>
				new CheckRunRef({
					id: index + 1,
					name,
					url: "",
					status: "completed",
					headSha,
					conclusion: "success",
					output: new ReportedCheckRunOutput({ title, summary: null, annotationsCount: 0 }),
				}),
		);

	/** Runs the scenario against a repository whose second commit carries `second`. */
	const judge = (
		second: ReadonlyArray<CheckRunRef>,
		{
			signoff = true,
			overlayAgain = [],
			secondTree = Effect.succeed(SECOND_TREE),
		}: {
			signoff?: boolean;
			overlayAgain?: LoadedScenario["overlayAgain"];
			secondTree?: Effect.Effect<string, HostError>;
		} = {},
	) => {
		const calls = fresh();
		const resets: Array<[string, string]> = [];
		const layer = ScenarioHost.layer({ botAppId: BOT_APP_ID, signoff: SIGNOFF, pollInterval: "15 seconds" }).pipe(
			Layer.provide(
				Layer.mergeAll(
					GitHubClient.layerTest(),
					GitHubContent.layerTest(),
					GitBranch.layerTest({
						sha: () => Effect.succeed(MAIN_SHA),
						upsert: () => Effect.succeed("created" as never),
						reset: (name, sha) => Effect.sync(() => void resets.push([name, sha])),
						delete: () => Effect.void,
					}),
					GitCommit.layerTest({
						get: (sha) =>
							Effect.succeed({ sha, treeSha: sha === NEW_SHA ? FIRST_TREE : MAIN_TREE, parents: [] } as never),
						createTree: (options) =>
							Effect.suspend(() => {
								calls.trees.push(options);
								return (calls.trees.length === 1 ? Effect.succeed(FIRST_TREE) : secondTree) as Effect.Effect<string>;
							}),
						createCommit: (options) =>
							Effect.sync(() => {
								calls.commits.push(options);
								return calls.commits.length === 1 ? NEW_SHA : SECOND_SHA;
							}),
					}),
					PullRequest.layerTest({
						create: () => Effect.succeed({ number: 7 } as never),
						update: (() => Effect.succeed({ number: 7 })) as never,
					}),
					CheckRun.layerTest({
						list: (ref) => Effect.succeed(ref === NEW_SHA ? checksOn(NEW_SHA, "Built") : second),
					}),
				),
			),
		);
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(runScenarios([scenario(signoff, overlayAgain)], "1"));
			yield* TestClock.adjust("700 seconds");
			const report = yield* Fiber.join(fiber);
			return {
				calls,
				resets,
				report,
				phase: report.scenarios[0]?.phases[0],
				markdown: renderMarkdown(report),
			};
		}).pipe(Effect.provide(layer));
	};

	it.effect("commits the first commit's tree on top of it, signed off, and judges that commit's checks", () =>
		Effect.gen(function* () {
			const { calls, resets, phase, report, markdown } = yield* judge(checksOn(SECOND_SHA, "Passed earlier"));
			expect(calls.commits[1]).toEqual({
				message: `docs: again\n\n${SIGNOFF}`,
				tree: FIRST_TREE,
				parents: [NEW_SHA],
			});
			// Nothing to change, so only the first commit's tree was ever built.
			expect(calls.trees).toHaveLength(1);
			expect(resets).toEqual([["scenario/monorepo-reuse/1", SECOND_SHA]]);
			expect(phase?.status).toBe("pass");
			expect(phase?.again?.status).toBe("pass");
			expect(report.failed).toBe(0);
			expect(markdown).toContain('| checks (again) | Build | title "Passed earlier" | title "Passed earlier" | ✅ |');
			expect(JSON.stringify(report)).toContain('"again":{"status":"pass"');
		}),
	);

	const overlayAgain = [{ path: "docs/note.md", content: "# Reworded\n", mode: "100644" as const }];

	it.effect("builds the second tree from the first commit's tree, not main's, when there are files to change", () =>
		Effect.gen(function* () {
			const { calls, phase } = yield* judge(checksOn(SECOND_SHA, "Passed earlier"), { overlayAgain });
			expect(calls.trees).toHaveLength(2);
			expect(calls.trees[1]?.baseTree).toBe(FIRST_TREE);
			expect(calls.trees[1]?.changes).toEqual([
				new FileContent({ path: "docs/note.md", content: "# Reworded\n", mode: "100644" }),
			]);
			expect(calls.commits[1]?.tree).toBe(SECOND_TREE);
			expect(calls.commits[1]?.parents).toEqual([NEW_SHA]);
			expect(phase?.status).toBe("pass");
		}),
	);

	it.effect("fails the second commit, and pushes nothing, when its tree cannot be built", () =>
		Effect.gen(function* () {
			const { calls, resets, phase } = yield* judge(checksOn(SECOND_SHA, "Passed earlier"), {
				overlayAgain,
				secondTree: Effect.fail(new HostError({ step: "x", reason: "422" })),
			});
			expect(phase?.again?.status).toBe("fail");
			expect(phase?.again?.reason).toContain("build the second tree");
			expect(calls.commits).toHaveLength(1);
			expect(resets).toEqual([]);
		}),
	);

	it.effect("leaves the trailer off when the scenario does not sign off", () =>
		Effect.gen(function* () {
			const { calls } = yield* judge(checksOn(SECOND_SHA, "Passed earlier"), { signoff: false });
			expect(calls.commits[1]?.message).toBe("docs: again");
		}),
	);

	it.effect("fails a second commit the bot ran again", () =>
		Effect.gen(function* () {
			const { phase, report } = yield* judge(checksOn(SECOND_SHA, "Built"));
			expect(phase?.status).toBe("fail");
			expect(phase?.again?.status).toBe("fail");
			expect(report.failed).toBe(1);
		}),
	);

	it.effect("fails a second commit that gets no checks", () =>
		Effect.gen(function* () {
			const { phase, report, markdown } = yield* judge([]);
			expect(phase?.expectations.every((e) => e.ok)).toBe(true);
			expect(phase?.status).toBe("fail");
			expect(phase?.again?.status).toBe("fail");
			expect(phase?.again?.reason).toContain("no result from the bot by 600s");
			expect(markdown).toContain("- checks (again): fail (DeadlineExpired");
			expect(report.failed).toBe(1);
		}),
	);

	it.effect("does not take the first commit's checks for the second's", () =>
		Effect.gen(function* () {
			const { phase } = yield* judge(checksOn(NEW_SHA, "Passed earlier"));
			expect(phase?.again?.status).toBe("fail");
		}),
	);
});

describe("a push while the first commit runs", () => {
	const SECOND_SHA = "d".repeat(40);
	const PENDING = { _tag: "pending", reason: "later" } as const;
	const NAMES = ["Test 1", "Test 2"] as const;
	const runUrl = (id: number) => `https://github.com/savvy-web/silk-integration/actions/runs/${id}`;

	const following = (
		deadlineSeconds: number,
		whileRunning: readonly [string, ...Array<string>] = NAMES,
	): LoadedScenario => ({
		scenario: {
			name: "monorepo-following",
			repo: REPO.fullName,
			trigger: { _tag: "open-pr", title: "test: x", commitMessage: "test: x" },
			phases: {
				checks: {
					_tag: "active",
					deadlineSeconds,
					again: {
						commitMessage: "docs: again",
						whileRunning,
						expect: {
							checks: { "Savvy Web": "success", "Test 1": "success", "Test 2": "success" },
							notTitles: { "Test 1": "Passed earlier", "Test 2": "Passed earlier" },
							sameRun: NAMES,
						},
					},
				},
				releasePr: PENDING,
				publish: PENDING,
				update: PENDING,
			},
		},
		repository: { ...REPO, mainWrites: false },
		overlay: [],
		overlayAgain: [],
		directory: "/scenarios/monorepo-following",
	});

	interface Seen {
		readonly status: "queued" | "in_progress" | "completed";
		/** Left out: a check with no details URL. */
		readonly url?: string;
	}

	const checkRun = (headSha: string, name: string, id: number, { status, url }: Seen) =>
		new CheckRunRef({
			id,
			name,
			url: "",
			status,
			headSha,
			conclusion: status === "completed" ? "success" : null,
			...(url === undefined ? {} : { detailsUrl: url }),
		});

	const running = (run: number): Seen => ({ status: "in_progress", url: runUrl(run) });
	const queued: Seen = {
		status: "queued",
		url: "https://github.com/savvy-web/silk-integration/actions/workflows/silk.yml",
	};
	const done = (url?: string): Seen => ({ status: "completed", ...(url === undefined ? {} : { url }) });

	const first = (one: Seen | undefined, two: Seen) => [
		...(one === undefined ? [] : [checkRun(NEW_SHA, "Test 1", 1, one)]),
		checkRun(NEW_SHA, "Test 2", 2, two),
	];
	const second = (one: Seen, two: Seen = done(runUrl(222))) => [
		checkRun(SECOND_SHA, "Savvy Web", 10, done()),
		checkRun(SECOND_SHA, "Test 1", 11, one),
		checkRun(SECOND_SHA, "Test 2", 12, two),
	];
	const bothRunning = () => first(running(111), running(222));

	/** Runs the scenario; `before` answers each read of the first commit's checks, numbered from 1. */
	const judge = (
		before: (read: number) => ReadonlyArray<CheckRunRef>,
		after: ReadonlyArray<CheckRunRef> | ((read: number) => ReadonlyArray<CheckRunRef>) = second(done(runUrl(111))),
		deadlineSeconds = 600,
		whileRunning?: readonly [string, ...Array<string>],
	) => {
		const calls = fresh();
		let reads = 0;
		let secondReads = 0;
		/** How many reads of the first commit's checks there were each time the branch moved. */
		const movedAfter: Array<number> = [];
		const closed: Array<string> = [];
		const layer = ScenarioHost.layer({ botAppId: BOT_APP_ID, signoff: SIGNOFF, pollInterval: "15 seconds" }).pipe(
			Layer.provide(
				Layer.mergeAll(
					GitHubClient.layerTest(),
					GitHubContent.layerTest(),
					GitBranch.layerTest({
						sha: () => Effect.succeed(MAIN_SHA),
						upsert: () => Effect.succeed("created" as never),
						reset: () => Effect.sync(() => void movedAfter.push(reads)),
						delete: (name) => Effect.sync(() => void closed.push(`delete ${name}`)),
					}),
					GitCommit.layerTest({
						get: (sha) => Effect.succeed({ sha, treeSha: MAIN_TREE, parents: [] } as never),
						createTree: () => Effect.succeed("n".repeat(40)),
						createCommit: (options) =>
							Effect.sync(() => {
								calls.commits.push(options);
								return calls.commits.length === 1 ? NEW_SHA : SECOND_SHA;
							}),
					}),
					PullRequest.layerTest({
						create: () => Effect.succeed({ number: 7 } as never),
						update: ((number: number) =>
							Effect.sync(() => {
								closed.push(`close ${number}`);
								return { number };
							})) as never,
					}),
					CheckRun.layerTest({
						list: (ref) =>
							Effect.sync(() => {
								if (ref === NEW_SHA) return before(++reads);
								return typeof after === "function" ? after(++secondReads) : after;
							}),
					}),
				),
			),
		);
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(runScenarios([following(deadlineSeconds, whileRunning)], "1"));
			yield* TestClock.adjust("1500 seconds");
			const report = yield* Fiber.join(fiber);
			return {
				reads,
				movedAfter,
				closed,
				report,
				phase: report.scenarios[0]?.phases[0],
				markdown: renderMarkdown(report),
			};
		}).pipe(Effect.provide(layer));
	};

	const CLEANED = ["close 7", "delete scenario/monorepo-following/1"];

	it.effect("pushes only once every named check is in progress, and does not judge the first commit", () =>
		Effect.gen(function* () {
			const { movedAfter, closed, phase, report, markdown } = yield* judge((read) =>
				read === 1 ? [] : read === 2 ? first(running(111), queued) : bothRunning(),
			);
			expect(movedAfter).toEqual([3]);
			expect(phase?.status).toBe("pass");
			expect(phase?.expectations).toEqual([]);
			expect(phase?.superseded).toEqual(NAMES);
			expect(phase?.again?.status).toBe("pass");
			expect(report.failed).toBe(0);
			expect(closed).toEqual(CLEANED);
			expect(markdown).toContain(
				"- checks: the first commit was not judged: the second was pushed while Test 1, Test 2 ran\n",
			);
			expect(markdown).toContain("| checks (again) | Test 1 | run 111 | run 111 | ✅ |");
		}),
	);

	it.effect("gives extra time to an open check while the finished ones still name the first commit's runs", () =>
		Effect.gen(function* () {
			// Test 2 completes on the fifth read, 60 seconds in: after the 30 second settle window.
			const { phase } = yield* judge(bothRunning, (read) =>
				second(done(runUrl(111)), read < 5 ? running(222) : done(runUrl(222))),
			);
			expect(phase?.again?.late).toEqual([{ name: "Test 2", seconds: 60, completed: true, cutShort: false }]);
			expect(phase?.status).toBe("pass");
		}),
	);

	it.effect("compares a sameRun check the push did not wait for, too", () =>
		Effect.gen(function* () {
			const { phase } = yield* judge(bothRunning, second(done(runUrl(111))), 600, ["Test 1"]);
			expect(phase?.again?.expectations).toContainEqual({
				name: "Test 2",
				expected: "run 222",
				observed: "run 222",
				ok: true,
			});
			expect(phase?.status).toBe("pass");
		}),
	);

	it.effect("fails, and never pushes, when a named check completes first", () =>
		Effect.gen(function* () {
			const { movedAfter, closed, reads, phase, report } = yield* judge((read) =>
				read === 1 ? first(running(111), queued) : first(done(runUrl(111)), running(222)),
			);
			expect(movedAfter).toEqual([]);
			expect(reads).toBe(2);
			expect(phase?.status).toBe("fail");
			expect(phase?.reason).toBe(
				"CheckEndedBeforePush: Test 1 (success) completed before the second commit could be pushed",
			);
			expect(phase?.again).toEqual({
				status: "not run",
				reason: "the second commit was not pushed",
				expectations: [],
			});
			expect(report.failed).toBe(1);
			expect(closed).toEqual(CLEANED);
		}),
	);

	it.effect("fails, and never pushes, when the named checks are not in progress by the deadline", () =>
		Effect.gen(function* () {
			const { movedAfter, closed, reads, phase, report } = yield* judge(() => first(undefined, queued), undefined, 60);
			expect(movedAfter).toEqual([]);
			expect(reads).toBe(5);
			expect(phase?.status).toBe("fail");
			expect(phase?.reason).toBe("ChecksNotRunning: not in progress by 60s: Test 1 (no check), Test 2 (queued)");
			expect(report.failed).toBe(1);
			expect(closed).toEqual(CLEANED);
		}),
	);

	const sameRunRow = (observed: string | null, expected = "run 111") => ({
		name: "Test 1",
		expected,
		observed,
		ok: false,
	});

	it.effect("takes the run id from a details URL that goes on to a job", () =>
		Effect.gen(function* () {
			const { phase } = yield* judge(bothRunning, second(done(`${runUrl(111)}/job/9`)));
			expect(phase?.status).toBe("pass");
		}),
	);

	it.effect("fails a check that points at another run", () =>
		Effect.gen(function* () {
			const { phase, report, closed } = yield* judge(bothRunning, second(done(runUrl(1112))));
			expect(phase?.status).toBe("fail");
			expect(phase?.again?.expectations).toContainEqual(sameRunRow("run 1112"));
			expect(report.failed).toBe(1);
			expect(closed).toEqual(CLEANED);
		}),
	);

	it.effect("fails a check with no details URL, or one that names no run", () =>
		Effect.gen(function* () {
			const none = yield* judge(bothRunning, second(done()));
			expect(none.phase?.again?.expectations).toContainEqual(sameRunRow("(no details URL)"));
			const workflow = yield* judge(bothRunning, second(done(queued.url)));
			expect(workflow.phase?.status).toBe("fail");
			expect(workflow.phase?.again?.expectations).toContainEqual(sameRunRow(`details URL "${queued.url}"`));
		}),
	);

	it.effect("fails when the first commit's check named no run, even if the second's names none either", () =>
		Effect.gen(function* () {
			const { phase } = yield* judge(() => first({ status: "in_progress" }, running(222)), second(done()));
			expect(phase?.status).toBe("fail");
			expect(phase?.again?.expectations).toContainEqual(
				sameRunRow("first commit (no details URL), second (no details URL)", "the first commit's run"),
			);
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
					GitHubClient.layerTest(),
					GitHubContent.layerTest(),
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

const HEAD_SHA = "h".repeat(40);
const OLD_SHA = "o".repeat(40);

/** What the stand-in for the marked repository holds; a test changes it between reads. */
interface World {
	/** The names under `.changeset/` on main; undefined when the directory does not exist. */
	names: ReadonlyArray<string> | undefined;
	/** Whether GitHub refuses to move main. */
	moved: boolean;
	/** The open release pull request's head, or none. */
	open: string | undefined;
	parents: ReadonlyArray<string>;
	/** What the release commit removes. */
	files: ReadonlyArray<string>;
	/** Set to hold the request that moves main until it is completed. */
	hold?: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> };
	applied: boolean;
	state: "open" | "closed";
	merged: boolean;
	branch: boolean;
	checks: ReadonlyArray<CheckRunRef>;
	requests: Array<{ route: string; params: Record<string, unknown> }>;
	trees: Array<ReadonlyArray<FileChange>>;
	commits: Array<{ message: string; tree: string; parents: ReadonlyArray<string> }>;
}

const world = (over: Partial<World> = {}): World => ({
	names: [],
	moved: false,
	open: undefined,
	parents: [MAIN_SHA],
	files: [".changeset/scenario-first.md"],
	applied: false,
	state: "open",
	merged: false,
	branch: true,
	checks: [],
	requests: [],
	trees: [],
	commits: [],
	...over,
});

const pull = (w: World, headSha: string) =>
	PullRequestInfo.make({
		number: 12,
		nodeId: "PR_12",
		url: "u",
		title: "release: 1.0.1",
		state: w.state,
		head: "changeset-release/main",
		headSha,
		base: "main",
		baseSha: MAIN_SHA,
		draft: false,
		merged: w.merged,
		mergedAt: Option.none(),
	});

const releaseHost = (w: World) => {
	const client = GitHubClient.layerTest({
		request: ((route: string, params: Record<string, unknown>) =>
			Effect.suspend(() => {
				w.requests.push({ route, params });
				if (route === "GET /repos/{owner}/{repo}/contents/{path}") {
					return w.names === undefined
						? Effect.fail(GitHubError.notFound(route, ".changeset"))
						: Effect.succeed(w.names.map((name) => ({ type: "file", name, path: `.changeset/${name}` })));
				}
				if (route === "PATCH /repos/{owner}/{repo}/git/refs/{ref}") {
					if (w.moved) return Effect.fail(GitHubError.rejected(route, 422, "Update is not a fast forward"));
					const applied = Effect.sync(() => {
						w.applied = true;
						return {};
					});
					const hold = w.hold;
					if (hold === undefined) return applied;
					return Deferred.succeed(hold.reached, undefined).pipe(
						Effect.andThen(Deferred.await(hold.release)),
						Effect.andThen(applied),
					);
				}
				if (route === "GET /repos/{owner}/{repo}/commits/{ref}") {
					return Effect.succeed({
						parents: w.parents.map((sha) => ({ sha })),
						commit: { verification: { verified: true } },
						author: { login: "savvy-web-staging[bot]" },
						files: w.files.map((filename) => ({ filename, status: "removed" })),
					});
				}
				return Effect.die(new Error(`unexpected route ${route}`));
			})) as never,
	});
	const services = Layer.mergeAll(
		client,
		GitHubContent.layerTest({
			getFile: (path, options) =>
				Effect.succeed(JSON.stringify({ name: path, version: options?.ref === MAIN_SHA ? "1.0.0" : "1.0.1" })),
		}),
		GitBranch.layerTest({
			sha: () => Effect.succeed(MAIN_SHA),
			exists: () => Effect.sync(() => w.branch),
		}),
		GitCommit.layerTest({
			get: (sha) => Effect.succeed({ sha, treeSha: MAIN_TREE, parents: [] } as never),
			createTree: (options) =>
				Effect.sync(() => {
					w.trees.push(options.changes);
					return "n".repeat(40);
				}),
			createCommit: (options) =>
				Effect.sync(() => {
					w.commits.push(options);
					return NEW_SHA;
				}),
		}),
		PullRequest.layerTest({
			list: ((options: unknown) =>
				Effect.sync(() => {
					w.requests.push({ route: "list", params: options as Record<string, unknown> });
					return w.open === undefined || w.state !== "open" ? [] : [pull(w, w.open)];
				})) as never,
			get: (() => Effect.sync(() => pull(w, w.open ?? HEAD_SHA))) as never,
			// What the previous head changed: GitHub can still answer this right after the branch moved.
			listFiles: () => Effect.succeed([{ path: ".changeset/scenario-old.md", status: "removed" }] as never),
		}),
		CheckRun.layerTest({ list: () => Effect.sync(() => w.checks) }),
	);
	return ScenarioHost.layer({ botAppId: BOT_APP_ID, signoff: SIGNOFF, pollInterval: "15 seconds" }).pipe(
		Layer.provide(services),
	);
};

const FIRST = { path: ".changeset/scenario-first.md", content: "one\n", mode: "100644" as const };
const commitInput = (add: ReadonlyArray<typeof FIRST> = [FIRST], removeScenarioChangesets = false) => ({
	message: "fix: add a change",
	add,
	removeScenarioChangesets,
});
const patches = (w: World) => w.requests.filter((r) => r.route.startsWith("PATCH"));

describe("ScenarioHost.commitToMain", () => {
	it.effect("commits signed off on main's head and moves main without force", () => {
		const w = world();
		return Effect.gen(function* () {
			const result = yield* (yield* ScenarioHost).commitToMain(REPO, commitInput());
			expect(result).toEqual({ headSha: NEW_SHA, changed: true });
			expect(w.commits).toEqual([
				{ message: `fix: add a change\n\n${SIGNOFF}`, tree: "n".repeat(40), parents: [MAIN_SHA] },
			]);
			expect(w.trees[0]).toEqual([new FileContent({ path: FIRST.path, content: "one\n", mode: "100644" })]);
			expect(patches(w)).toEqual([
				{
					route: "PATCH /repos/{owner}/{repo}/git/refs/{ref}",
					params: {
						owner: "savvy-web",
						repo: "silk-scenario-single",
						ref: "heads/main",
						sha: NEW_SHA,
						force: false,
					},
				},
			]);
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("removes only the scenario changesets", () => {
		const w = world({
			names: ["config.json", "scenario-first.md", "other.md", "scenario-x.json", "scenario-second.md"],
		});
		return Effect.gen(function* () {
			const result = yield* (yield* ScenarioHost).commitToMain(REPO, commitInput([], true));
			expect(result.changed).toBe(true);
			expect(w.trees[0]).toEqual([
				new FileDeletion({ path: ".changeset/scenario-first.md" }),
				new FileDeletion({ path: ".changeset/scenario-second.md" }),
			]);
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("makes no commit when there is nothing to remove, with or without the directory", () => {
		const empty = world({ names: ["config.json"] });
		const missing = world({ names: undefined });
		return Effect.gen(function* () {
			for (const w of [empty, missing]) {
				const result = yield* Effect.gen(function* () {
					return yield* (yield* ScenarioHost).commitToMain(REPO, commitInput([], true));
				}).pipe(Effect.provide(releaseHost(w)));
				expect(result).toEqual({ headSha: MAIN_SHA, changed: false });
				expect(w.commits).toEqual([]);
				expect(patches(w)).toEqual([]);
			}
		});
	});

	it.effect("fails when main moved, and never forces", () => {
		const w = world({ moved: true });
		return Effect.gen(function* () {
			const error = yield* Effect.flip((yield* ScenarioHost).commitToMain(REPO, commitInput()));
			expect(error.message).toContain("move main");
			expect(error.message).toContain("not a fast forward");
			expect(patches(w).map((r) => r.params.force)).toEqual([false]);
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("does not let an interrupt abandon the request that moves main", () => {
		const w = world();
		return Effect.gen(function* () {
			const hold = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
			w.hold = hold;
			const fiber = yield* Effect.forkChild((yield* ScenarioHost).commitToMain(REPO, commitInput()));
			yield* Deferred.await(hold.reached);
			const stop = yield* Effect.forkChild(Fiber.interrupt(fiber));
			yield* TestClock.adjust("1 second");
			expect(stop.pollUnsafe()).toBeUndefined();
			yield* Deferred.succeed(hold.release, undefined);
			yield* Fiber.join(stop);
			expect(w.applied).toBe(true);
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("refuses a repository not marked for it, before any call", () => {
		const w = world();
		return Effect.gen(function* () {
			const repo = { ...REPO, name: "silk-integration", fullName: "savvy-web/silk-integration", mainWrites: false };
			const error = yield* Effect.flip((yield* ScenarioHost).commitToMain(repo, commitInput()));
			expect(error.message).toContain("savvy-web/silk-integration is not marked for commits to main");
			expect(w.requests).toEqual([]);
			expect(w.commits).toEqual([]);
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("refuses a path outside .changeset/scenario-*.md, before any call", () => {
		const w = world();
		return Effect.gen(function* () {
			const host = yield* ScenarioHost;
			for (const path of [
				"package.json",
				".changeset/config.json",
				".changeset/other.md",
				".changeset/scenario-a/b.md",
				".changeset/scenario-a.md.txt",
				"x/.changeset/scenario-a.md",
			]) {
				const error = yield* Effect.flip(host.commitToMain(REPO, commitInput([FIRST, { ...FIRST, path }])));
				expect(error.message, path).toContain(path);
			}
			expect(w.requests).toEqual([]);
			expect(w.commits).toEqual([]);
		}).pipe(Effect.provide(releaseHost(w)));
	});
});

const botCheck = (name: string, conclusion: "success" | "failure" | "cancelled") =>
	new CheckRunRef({ id: 1, name, url: "", status: "completed", headSha: MAIN_SHA, conclusion });

describe("ScenarioHost.awaitRelease", () => {
	const wait = Effect.gen(function* () {
		return yield* (yield* ScenarioHost).awaitRelease(REPO, { mainSha: MAIN_SHA, deadline: "60 seconds" });
	});

	it.effect("waits for a pull request whose head's only parent is the commit on main", () => {
		const w = world({ parents: [OLD_SHA] });
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(wait);
			yield* TestClock.adjust("14 seconds");
			w.open = HEAD_SHA;
			yield* TestClock.adjust("15 seconds");
			// Still the release commit of an earlier push.
			expect(fiber.pollUnsafe()).toBeUndefined();
			w.parents = [MAIN_SHA];
			yield* TestClock.adjust("15 seconds");
			expect(yield* Fiber.join(fiber)).toEqual({
				number: 12,
				title: "release: 1.0.1",
				headSha: HEAD_SHA,
				parents: [MAIN_SHA],
				verified: true,
				authorLogin: "savvy-web-staging[bot]",
				version: "1.0.1",
				mainVersion: "1.0.0",
				files: [{ path: ".changeset/scenario-first.md", status: "removed" }],
			});
			expect(w.requests.find((r) => r.route === "list")?.params).toEqual({
				head: "changeset-release/main",
				base: "main",
				state: "open",
			});
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("fails plainly on a release commit whose file list is cut", () => {
		const w = world({ open: HEAD_SHA, files: Array.from({ length: 300 }, (_, i) => `f${i}`) });
		return Effect.gen(function* () {
			const error = yield* Effect.flip(wait);
			expect(error.message).toContain("300 files or more");
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("names every refusing check with its title, and says when another commit landed", () => {
		const titled = (id: number, name: string, conclusion: "cancelled" | "neutral" | "failure", title: string) =>
			new CheckRunRef({
				id,
				name,
				url: "",
				status: "completed",
				headSha: MAIN_SHA,
				conclusion,
				output: new ReportedCheckRunOutput({ title, summary: null, annotationsCount: 0 }),
			});
		const superseded = world({
			checks: [titled(1, "Release Pull Request", "neutral", "Superseded")],
		});
		const failed = world({
			checks: [
				titled(1, "Savvy Web", "failure", "1 check failed"),
				titled(2, "Release Pull Request", "cancelled", "Not run"),
			],
		});
		const message = (w: World) =>
			Effect.flip(wait).pipe(
				Effect.map((error) => error.message),
				Effect.provide(releaseHost(w)),
			);
		return Effect.gen(function* () {
			const landed = yield* message(superseded);
			expect(landed).toContain('Release Pull Request concluded neutral ("Superseded")');
			expect(landed).toContain("another commit landed on main");
			const notRun = yield* message(failed);
			expect(notRun).toContain('Savvy Web concluded failure ("1 check failed")');
			expect(notRun).toContain('Release Pull Request concluded cancelled ("Not run")');
			expect(notRun).not.toContain("another commit");
		});
	});

	it.effect("gives up at the deadline", () => {
		const w = world();
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(Effect.flip(wait));
			yield* TestClock.adjust("60 seconds");
			expect((yield* Fiber.join(fiber))._tag).toBe("DeadlineExpired");
		}).pipe(Effect.provide(releaseHost(w)));
	});

	for (const [name, conclusion] of [
		["Savvy Web", "cancelled"],
		["Release Pull Request", "failure"],
	] as const) {
		it.effect(`fails at once when ${name} on the commit concluded ${conclusion}`, () => {
			const w = world({ checks: [botCheck(name, conclusion)] });
			return Effect.gen(function* () {
				const error = yield* Effect.flip(wait);
				expect(error._tag).toBe("HostError");
				expect(error.message).toContain(`${name} concluded ${conclusion}`);
			}).pipe(Effect.provide(releaseHost(w)));
		});
	}
});

describe("ScenarioHost.awaitNoRelease", () => {
	const wait = Effect.gen(function* () {
		return yield* (yield* ScenarioHost).awaitNoRelease(REPO, { number: 12, deadline: "60 seconds" });
	});

	it.effect("waits for the close and then for the branch to go", () => {
		const w = world();
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(wait);
			yield* TestClock.adjust("14 seconds");
			w.state = "closed";
			yield* TestClock.adjust("15 seconds");
			expect(fiber.pollUnsafe()).toBeUndefined();
			w.branch = false;
			yield* TestClock.adjust("15 seconds");
			expect(yield* Fiber.join(fiber)).toEqual({ state: "closed", merged: false, branchGone: true });
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("answers a closed pull request whose branch stayed, at the deadline", () => {
		const w = world({ state: "closed" });
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(wait);
			yield* TestClock.adjust("60 seconds");
			expect(yield* Fiber.join(fiber)).toEqual({ state: "closed", merged: false, branchGone: false });
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("answers a merged pull request at once", () => {
		const w = world({ state: "closed", merged: true });
		return Effect.gen(function* () {
			expect(yield* wait).toEqual({ state: "closed", merged: true, branchGone: false });
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("fails when the pull request is still open at the deadline", () => {
		const w = world();
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(Effect.flip(wait));
			yield* TestClock.adjust("60 seconds");
			expect((yield* Fiber.join(fiber))._tag).toBe("DeadlineExpired");
		}).pipe(Effect.provide(releaseHost(w)));
	});

	it.effect("fails at once when the bot cancelled the commit that was to close it", () => {
		const w = world({ checks: [botCheck("Savvy Web", "cancelled")] });
		return Effect.gen(function* () {
			const host = yield* ScenarioHost;
			const error = yield* Effect.flip(
				host.awaitNoRelease(REPO, { number: 12, mainSha: MAIN_SHA, deadline: "60 seconds" }),
			);
			expect(error.message).toContain("Savvy Web concluded cancelled");
		}).pipe(Effect.provide(releaseHost(w)));
	});
});

describe("ScenarioHost.findRelease", () => {
	it.effect("names the open release pull request, or nothing", () => {
		const w = world();
		return Effect.gen(function* () {
			const host = yield* ScenarioHost;
			expect(yield* host.findRelease(REPO)).toBeUndefined();
			w.open = HEAD_SHA;
			expect(yield* host.findRelease(REPO)).toBe(12);
		}).pipe(Effect.provide(releaseHost(w)));
	});
});
