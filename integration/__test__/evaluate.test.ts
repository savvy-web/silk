import { describe, expect, it } from "@effect/vitest";
import { CheckRunRef } from "@effected/github";
import { evaluateChecks, pendingReport } from "../src/evaluate.js";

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
