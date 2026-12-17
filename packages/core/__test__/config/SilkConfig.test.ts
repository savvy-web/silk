import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { SilkCommitRules, decodeSilkConfig } from "../../src/index.js";

const decode = (input: unknown) => Effect.runSyncExit(decodeSilkConfig(input));

describe("decodeSilkConfig", () => {
	it("decodes an empty file: every table is optional", () => {
		expect(Exit.isSuccess(decode({}))).toBe(true);
	});

	it("decodes the [commit] table and accepts the editor's $schema key", () => {
		const exit = decode({
			$schema: "https://raw.githubusercontent.com/savvy-web/silk/main/schemas/6.0/config.json",
			commit: { dco: true, scopes: ["cli", "core"], noMarkdown: true, proseOnly: false, bodyMaxLineLength: 200 },
		});
		expect(Exit.isSuccess(exit)).toBe(true);
	});

	it("rejects an unknown key, so a typo in the file is an error and not a silent default", () => {
		expect(Exit.isFailure(decode({ comit: { dco: true } }))).toBe(true);
		expect(Exit.isFailure(decode({ commit: { dcoo: true } }))).toBe(true);
	});

	it("rejects a body line length that is not a positive integer", () => {
		expect(Exit.isFailure(decode({ commit: { bodyMaxLineLength: 0 } }))).toBe(true);
		expect(Exit.isFailure(decode({ commit: { bodyMaxLineLength: 1.5 } }))).toBe(true);
	});

	it("hands its [commit] table to SilkCommitRules as the options", () => {
		const config = Effect.runSync(decodeSilkConfig({ commit: { scopes: ["core"] } }));
		const rules = (text: string) =>
			SilkCommitRules.lint(text, config.commit)
				.findings.filter((finding) => finding.severity === "error")
				.map((finding) => finding.rule);
		expect(rules("fix(core): keep the thing")).toEqual([]);
		expect(rules("fix(cli): keep the thing")).toEqual(["silk/scope-enum"]);
	});
});
