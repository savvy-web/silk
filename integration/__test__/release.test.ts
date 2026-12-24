import { describe, expect, it } from "@effect/vitest";
import { STAGING_BOT_LOGIN, evaluateClose, evaluateRelease } from "../src/evaluate.js";
import type { ReleaseRead } from "../src/host.js";

const MAIN = "m".repeat(40);
const HEAD = "h".repeat(40);
const CHANGESET = ".changeset/scenario-first.md";

const read: ReleaseRead = {
	number: 12,
	title: "release: 1.0.1",
	headSha: HEAD,
	parents: [MAIN],
	verified: true,
	authorLogin: STAGING_BOT_LOGIN,
	version: "1.0.1",
	mainVersion: "1.0.0",
	files: [
		{ path: CHANGESET, status: "removed" },
		{ path: "CHANGELOG.md", status: "added" },
		{ path: "package.json", status: "modified" },
	],
};

const judge = (over: Partial<ReleaseRead> = {}, previous?: { number: number; headSha: string; title: string }) =>
	evaluateRelease({
		read: { ...read, ...over },
		mainSha: MAIN,
		changesets: [CHANGESET],
		...(previous === undefined ? {} : { previous }),
	});
const wrong = (report: ReturnType<typeof judge>) => report.expectations.filter((e) => !e.ok).map((e) => e.name);

describe("evaluateRelease", () => {
	it("passes a release pull request that keeps every rule", () => {
		const report = judge();
		expect(report.status).toBe("pass");
		expect(report.expectations.map((e) => e.name)).toEqual([
			"pull request",
			"title",
			"version",
			"commit verified",
			"commit author",
			"commit parents",
			"CHANGELOG.md",
			"package.json",
			CHANGESET,
			"other files",
		]);
	});

	it.each([
		["title", { title: "release: 1.0.0" }],
		["version", { version: "1.0.0", title: "release: 1.0.0" }],
		["commit verified", { verified: false }],
		["commit author", { authorLogin: "someone" }],
		["commit parents", { parents: [MAIN, HEAD] }],
		["package.json", { files: read.files.filter((f) => f.path !== "package.json") }],
		["CHANGELOG.md", { files: read.files.filter((f) => f.path !== "CHANGELOG.md") }],
		[CHANGESET, { files: [{ path: CHANGESET, status: "modified" }, ...read.files.slice(1)] }],
		["other files", { files: [...read.files, { path: "src/index.ts", status: "modified" }] }],
		["other files", { files: [...read.files, { path: ".changeset/config.json", status: "removed" }] }],
	] as const)("fails on %s alone", (name, over) => {
		expect(wrong(judge(over))).toEqual([name]);
		expect(judge(over).status).toBe("fail");
	});

	it("wants the same pull request on a new commit with a new title after a further push", () => {
		const previous = { number: 12, headSha: "o".repeat(40), title: "release: 1.0.0" };
		expect(judge({}, previous).status).toBe("pass");
		expect(wrong(judge({}, { ...previous, number: 11 }))).toEqual(["pull request"]);
		expect(wrong(judge({}, { ...previous, headSha: HEAD }))).toEqual(["new commit"]);
		// The second changeset removed but its bump ignored: the version, and so the title, stay.
		expect(wrong(judge({}, { ...previous, title: "release: 1.0.1" }))).toEqual(["new title"]);
	});
});

describe("evaluateClose", () => {
	it("passes a closed, unmerged pull request whose branch is gone", () => {
		expect(evaluateClose({ state: "closed", merged: false, branchGone: true }).status).toBe("pass");
	});

	it.each([
		["state", { state: "open", merged: false, branchGone: true }],
		["merged", { state: "closed", merged: true, branchGone: true }],
		["branch", { state: "closed", merged: false, branchGone: false }],
	] as const)("fails on %s alone", (name, over) => {
		const report = evaluateClose(over);
		expect(report.status).toBe("fail");
		expect(report.expectations.filter((e) => !e.ok).map((e) => e.name)).toEqual([name]);
	});
});
