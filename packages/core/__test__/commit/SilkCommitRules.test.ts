import { describe, expect, it } from "@effect/vitest";
import { COMMIT_TYPES, SilkCommitRules } from "../../src/index.js";

const SIGNOFF = "Signed-off-by: C. Spencer Beggs <spencer@beggs.codes>";

/** The rule names a report flagged as errors, in report order. */
const errors = (text: string, options?: Parameters<typeof SilkCommitRules.lint>[1]): ReadonlyArray<string> =>
	SilkCommitRules.lint(text, options)
		.findings.filter((finding) => finding.severity === "error")
		.map((finding) => finding.rule);

describe("SilkCommitRules.lint", () => {
	it("accepts a conventional, signed-off message with dash bullets", () => {
		const report = SilkCommitRules.lint(
			`feat(cli): add the thing\n\n- one change\n- another change\n\nCloses #12\n\n${SIGNOFF}\n`,
			{ dco: true },
		);
		expect(report.findings).toEqual([]);
		expect(report.valid).toBe(true);
	});

	it("accepts every Silk commit type, and rejects one outside the list", () => {
		for (const type of COMMIT_TYPES.filter((name) => name !== "tdd")) {
			expect(errors(`${type}: change the thing`)).toEqual([]);
		}
		expect(errors("feature: change the thing")).toEqual(["type-enum"]);
	});

	it("requires a goalId:state scope on tdd commits", () => {
		expect(errors("tdd(12:red): pin the failing case")).toEqual([]);
		expect(errors("tdd: pin the failing case")).toEqual(["silk/tdd-scope"]);
		expect(errors("tdd(red): pin the failing case")).toEqual(["silk/tdd-scope"]);
	});

	it("rejects markdown in the body, but not dash bullets or __DUNDER__ identifiers", () => {
		expect(errors("fix: x\n\nUse **bold** here")).toEqual(["silk/body-no-markdown"]);
		expect(errors("fix: x\n\n1. first\n2. second")).toEqual(["silk/body-no-markdown"]);
		expect(errors("fix: x\n\nSee [the docs](https://example.com)")).toEqual(["silk/body-no-markdown"]);
		expect(errors("fix: x\n\nUse `a`, `b` and `c` here")).toEqual(["silk/body-no-markdown"]);
		expect(errors("fix: x\n\n- a bullet\n- reads __PACKAGE_VERSION__ and `one` code span")).toEqual([]);
	});

	it("rejects markdown in the subject", () => {
		expect(errors("fix: see [docs](https://example.com)")).toEqual(["silk/subject-no-markdown"]);
	});

	it("drops the markdown rules when noMarkdown is false", () => {
		expect(errors("fix: x\n\nUse **bold** here", { noMarkdown: false })).toEqual([]);
	});

	it("requires a Signed-off-by trailer only under dco, matching its token case-insensitively", () => {
		expect(errors("fix: x")).toEqual([]);
		expect(errors("fix: x", { dco: true })).toEqual(["signed-off-by"]);
		expect(errors(`fix: x\n\n${SIGNOFF.replace("Signed-off-by", "signed-off-by")}`, { dco: true })).toEqual([]);
	});

	it("allows body lines up to 300 characters", () => {
		expect(errors(`fix: x\n\n${"a".repeat(300)}`)).toEqual([]);
		expect(errors(`fix: x\n\n${"a".repeat(301)}`)).toEqual(["body-max-line-length"]);
	});

	it("with scopes, enforces the scope list in place of the tdd rule, still accepting a tdd scope", () => {
		const options = { scopes: ["cli", "mcp"] };
		expect(errors("feat(cli): x", options)).toEqual([]);
		expect(errors("feat(api): x", options)).toEqual(["silk/scope-enum"]);
		expect(errors("feat: x", options)).toEqual(["silk/scope-enum"]);
		expect(errors("tdd(3:green): x", options)).toEqual([]);
		expect(errors("tdd(green): x", options)).toEqual(["silk/scope-enum"]);
	});
});

describe("SilkCommitRules.ruleset", () => {
	it("names the conventional baseline plus the Silk house rules", () => {
		const names = SilkCommitRules.ruleset({ dco: true }).map((rule) => rule.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"type-enum",
				"header-max-length",
				"body-max-line-length",
				"signed-off-by",
				"silk/body-no-markdown",
				"silk/subject-no-markdown",
				"silk/tdd-scope",
			]),
		);
		expect(names).not.toContain("silk/scope-enum");
		expect(names).not.toContain("silk/body-prose-only");
	});

	it("adds silk/body-prose-only on request", () => {
		expect(errors("fix: x\n\n- a bullet", { proseOnly: true })).toEqual(["silk/body-prose-only"]);
	});
});
