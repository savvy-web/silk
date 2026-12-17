import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, beforeEach } from "vitest";

import { lintCommitMessageFile } from "../../src/commands/commit/lint.js";

let root: string;

const message = (text: string): string => {
	const file = join(root, "MSG");
	writeFileSync(file, text);
	return file;
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "savvy-commit-lint-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("lintCommitMessageFile (savvy commit lint)", () => {
	it.effect("checks the file in-process against the Silk rules, spawning nothing", () =>
		Effect.gen(function* () {
			const report = yield* lintCommitMessageFile(root, message("feat(cli): add the thing\n\n- one change\n"));
			expect(report.valid).toBe(true);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.effect("reports a Silk house-rule violation by rule name", () =>
		Effect.gen(function* () {
			const report = yield* lintCommitMessageFile(root, message("fix: x\n\nUse **bold** here\n"));
			expect(report.valid).toBe(false);
			expect(report.findings.map((finding) => finding.rule)).toEqual(["silk/body-no-markdown"]);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.effect("requires a sign-off when the repository carries a DCO file", () =>
		Effect.gen(function* () {
			writeFileSync(join(root, "DCO"), "Developer Certificate of Origin\n");
			const unsigned = yield* lintCommitMessageFile(root, message("fix: x\n"));
			expect(unsigned.findings.map((finding) => finding.rule)).toEqual(["signed-off-by"]);
			const signed = yield* lintCommitMessageFile(root, message("fix: x\n\nSigned-off-by: A B <a@b.c>\n"));
			expect(signed.valid).toBe(true);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.effect("ignores git's comment lines, as git does before it records the message", () =>
		Effect.gen(function* () {
			const report = yield* lintCommitMessageFile(
				root,
				message(`fix: x\n\n# Please enter the commit message. ${"#".repeat(400)}\n`),
			);
			expect(report.valid).toBe(true);
		}).pipe(Effect.provide(NodeServices.layer)),
	);
});
