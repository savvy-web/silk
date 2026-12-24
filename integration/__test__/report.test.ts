import { describe, expect, it } from "@effect/vitest";
import { renderMarkdown } from "../src/report.js";
import type { RunReport } from "../src/run.js";

const report: RunReport = {
	runId: "42",
	failed: 1,
	pending: 3,
	scenarios: [
		{
			scenario: "failures-title",
			repo: "savvy-web/silk-scenario-failures",
			phases: [
				{
					phase: "checks",
					status: "fail",
					expectations: [
						{ name: "PR Title", expected: "failure", observed: "failure", ok: true },
						{ name: "DCO", expected: "success", observed: null, ok: false },
					],
				},
				{ phase: "releasePr", status: "pending", reason: "the bot does not handle this phase yet", expectations: [] },
			],
			cleanup: { prClosed: true, branchDeleted: true },
		},
	],
};

describe("renderMarkdown", () => {
	it("renders one row per expectation and marks pending phases", () => {
		const md = renderMarkdown(report);
		expect(md).toContain("# Silk scenarios: run 42");
		expect(md).toContain("1 failed, 3 pending");
		expect(md).toContain("## failures-title (savvy-web/silk-scenario-failures)");
		expect(md).toContain("| checks | PR Title | failure | failure | ✅ |");
		expect(md).toContain("| checks | DCO | success | (nothing) | ❌ |");
		expect(md).toContain("releasePr: pending (the bot does not handle this phase yet)");
		expect(md).toContain("Cleanup: PR closed, branch deleted");
	});

	const withAgain = (again: NonNullable<RunReport["scenarios"][number]["phases"][number]["again"]>): RunReport => ({
		runId: "1",
		failed: 1,
		pending: 0,
		scenarios: [
			{
				scenario: "s",
				repo: "r",
				phases: [
					{
						phase: "checks",
						status: "fail",
						expectations: [{ name: "Build", expected: "success", observed: "success", ok: true }],
						again,
					},
				],
			},
		],
	});

	it("tells the second commit's rows from the first's", () => {
		const md = renderMarkdown(
			withAgain({
				status: "fail",
				expectations: [{ name: "Build", expected: 'title "a|b"', observed: "(no title)", ok: false }],
			}),
		);
		expect(md).toContain("| checks | Build | success | success | ✅ |");
		expect(md).toContain('| checks (again) | Build | title "a\\|b" | (no title) | ❌ |');
	});

	it("says when the second commit was not run", () => {
		const md = renderMarkdown(withAgain({ status: "not run", reason: "the first commit failed", expectations: [] }));
		expect(md).toContain("- checks (again): not run (the first commit failed)");
	});
});

describe("renderMarkdown of a release scenario", () => {
	const release = (main: NonNullable<RunReport["scenarios"][number]["main"]>): RunReport => ({
		runId: "1",
		failed: 1,
		pending: 1,
		scenarios: [
			{
				scenario: "single-release",
				repo: "r",
				phases: [
					{
						phase: "releasePr",
						status: "fail",
						expectations: [{ name: "title", expected: "a", observed: "b", ok: false }],
					},
					{ phase: "update", status: "not run", reason: "the releasePr phase failed", expectations: [] },
				],
				main,
			},
		],
	});

	it("shows a phase that was not run and a clean main", () => {
		const md = renderMarkdown(release({ changesetsRemoved: true, releaseOpen: false }));
		expect(md).toContain("| releasePr | title | a | b | ❌ |");
		expect(md).toContain("- update: not run (the releasePr phase failed)");
		expect(md).toContain("- Cleanup: main free of scenario changesets, no release pull request open\n");
	});

	it("says what cleanup left behind", () => {
		const md = renderMarkdown(release({ changesetsRemoved: false, releaseOpen: true, error: "boom" }));
		expect(md).toContain(
			"- Cleanup: main NOT free of scenario changesets, a release pull request is STILL open (boom)",
		);
	});
});
