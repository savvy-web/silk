import { describe, expect, it } from "@effect/vitest";
import { CheckRunRef, ReportedCheckRunOutput } from "@effected/github";
import { evaluateChecks, onlyUnfinished, pendingReport } from "../src/evaluate.js";

const HEAD = "a".repeat(40);
let nextId = 1;
const run = (
	name: string,
	conclusion: "success" | "failure" | null,
	over: Partial<{ headSha: string; id: number }> = {},
) =>
	new CheckRunRef({
		id: over.id ?? nextId++,
		name,
		url: "",
		status: conclusion === null ? "in_progress" : "completed",
		headSha: over.headSha ?? HEAD,
		conclusion,
	});
const expect2 = (checks: Record<string, "success" | "failure">) => ({ checks });

describe("evaluateChecks", () => {
	it("passes when every expected run has its conclusion", () => {
		const report = evaluateChecks(expect2({ "Savvy Web": "success", DCO: "success" }), HEAD, [
			run("Savvy Web", "success"),
			run("DCO", "success"),
		]);
		expect(report.status).toBe("pass");
		expect(report.phase).toBe("checks");
		expect(report.expectations.every((e) => e.ok)).toBe(true);
	});

	it("fails a missing run with observed null", () => {
		const report = evaluateChecks(expect2({ "Savvy Web": "success", DCO: "success" }), HEAD, [
			run("Savvy Web", "success"),
		]);
		expect(report.status).toBe("fail");
		expect(report.expectations).toContainEqual({ name: "DCO", expected: "success", observed: null, ok: false });
	});

	it("fails a wrong conclusion", () => {
		const report = evaluateChecks(expect2({ DCO: "success" }), HEAD, [run("DCO", "failure")]);
		expect(report.status).toBe("fail");
		expect(report.expectations).toEqual([{ name: "DCO", expected: "success", observed: "failure", ok: false }]);
	});

	it("fails an unexpected run", () => {
		const report = evaluateChecks(expect2({ DCO: "success" }), HEAD, [
			run("DCO", "success"),
			run("Typecheck", "success"),
		]);
		expect(report.status).toBe("fail");
		expect(report.expectations).toContainEqual({
			name: "Typecheck",
			expected: "absent",
			observed: "success",
			ok: false,
		});
	});

	it("ignores runs on another head sha", () => {
		const report = evaluateChecks(expect2({ DCO: "success" }), HEAD, [
			run("DCO", "success"),
			run("DCO", "failure", { headSha: "b".repeat(40), id: 999 }),
			run("Stale", "failure", { headSha: "b".repeat(40) }),
		]);
		expect(report.status).toBe("pass");
	});

	it("takes the newest run per name", () => {
		const report = evaluateChecks(expect2({ DCO: "success" }), HEAD, [
			run("DCO", "success", { id: 20 }),
			run("DCO", "failure", { id: 10 }),
		]);
		expect(report.status).toBe("pass");
	});

	it('treats a run that is not completed as observed "in_progress"', () => {
		const report = evaluateChecks(expect2({ DCO: "success" }), HEAD, [run("DCO", null)]);
		expect(report.status).toBe("fail");
		expect(report.expectations).toEqual([{ name: "DCO", expected: "success", observed: "in_progress", ok: false }]);
	});
});

const titled = (name: string, title: string | null, conclusion: "success" | null = "success") =>
	new CheckRunRef({
		id: nextId++,
		name,
		url: "",
		status: conclusion === null ? "in_progress" : "completed",
		headSha: HEAD,
		conclusion,
		output: new ReportedCheckRunOutput({ title, summary: null, annotationsCount: 0 }),
	});

describe("evaluateChecks titles", () => {
	const expected = { checks: { Build: "success" as const }, titles: { Build: "Passed earlier" } };
	const titleRow = (observed: string | null, ok: boolean) => ({
		name: "Build",
		expected: 'title "Passed earlier"',
		observed,
		ok,
	});

	it("passes the exact title", () => {
		const report = evaluateChecks(expected, HEAD, [titled("Build", "Passed earlier")]);
		expect(report.status).toBe("pass");
		expect(report.expectations).toContainEqual(titleRow('title "Passed earlier"', true));
	});

	it("fails another title", () => {
		const report = evaluateChecks(expected, HEAD, [titled("Build", "Passed earlier today")]);
		expect(report.status).toBe("fail");
		expect(report.expectations).toContainEqual(titleRow('title "Passed earlier today"', false));
	});

	it("fails a missing title, whether the run has no output or a null one", () => {
		for (const build of [run("Build", "success"), titled("Build", null)]) {
			const report = evaluateChecks(expected, HEAD, [build]);
			expect(report.status).toBe("fail");
			expect(report.expectations).toContainEqual(titleRow("(no title)", false));
		}
	});

	it("fails the title of a check that is missing, even one with no expected conclusion", () => {
		const report = evaluateChecks({ checks: {}, titles: { Build: "Passed earlier" } }, HEAD, []);
		expect(report.status).toBe("fail");
		expect(report.expectations).toEqual([titleRow(null, false)]);
	});

	const forbidden = { checks: { DCO: "success" as const }, notTitles: { DCO: "Passed earlier" } };

	it("passes a completed check without the forbidden title", () => {
		for (const dco of [titled("DCO", "All commits are signed off"), run("DCO", "success")]) {
			expect(evaluateChecks(forbidden, HEAD, [dco]).status).toBe("pass");
		}
	});

	it("fails the forbidden title", () => {
		const report = evaluateChecks(forbidden, HEAD, [titled("DCO", "Passed earlier")]);
		expect(report.status).toBe("fail");
		expect(report.expectations).toContainEqual({
			name: "DCO",
			expected: 'title not "Passed earlier"',
			observed: 'title "Passed earlier"',
			ok: false,
		});
	});

	it("never passes a forbidden title on a check that is missing or not completed", () => {
		for (const runs of [[], [titled("DCO", "Running", null)]]) {
			const report = evaluateChecks({ checks: {}, notTitles: { DCO: "Passed earlier" } }, HEAD, runs);
			expect(report.status).toBe("fail");
		}
	});

	it("waits for an open check's title, not for a completed check's wrong one", () => {
		expect(onlyUnfinished(expected, HEAD, [titled("Build", null, null)])).toBe(true);
		expect(onlyUnfinished(expected, HEAD, [titled("Build", "Built")])).toBe(false);
	});
});

describe("pendingReport", () => {
	it("reports the phase as pending with its reason and no expectations", () => {
		expect(pendingReport("publish", "later")).toEqual({
			phase: "publish",
			status: "pending",
			reason: "later",
			expectations: [],
		});
	});
});
