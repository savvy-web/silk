import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { ScriptedSpawner } from "@effected/commands";
import { Effect } from "effect";
import { afterEach, beforeEach } from "vitest";

import { runCommitlintLast } from "../../src/commands/commit/hooks/post-commit-verify.js";

let root: string;

const projectFor = (packageManager: string) =>
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", packageManager }));

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "savvy-commitlint-run-"));
	projectFor("pnpm@10.0.0");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("runCommitlintLast (savvy commit hook post-commit-verify)", () => {
	it.effect("answers not-failed on a zero exit, replaying --last in the repo root", () =>
		Effect.gen(function* () {
			const spawner = ScriptedSpawner.make(() => ({}));
			expect(yield* runCommitlintLast(root).pipe(Effect.provide(spawner.layer))).toBe(false);
			expect(spawner.spawns[0]?.args).toEqual(["exec", "commitlint", "--last"]);
			expect(spawner.spawns[0]?.cwd).toBe(root);
		}),
	);

	it.effect("answers failed on a non-zero exit", () =>
		Effect.gen(function* () {
			const spawner = ScriptedSpawner.make(() => ({ exit: 1 }));
			expect(yield* runCommitlintLast(root).pipe(Effect.provide(spawner.layer))).toBe(true);
		}),
	);

	it.effect("answers failed when the launcher never starts", () =>
		Effect.gen(function* () {
			const spawner = ScriptedSpawner.make((command) => ScriptedSpawner.notFound(command));
			expect(yield* runCommitlintLast(root).pipe(Effect.provide(spawner.layer))).toBe(true);
		}),
	);
});
