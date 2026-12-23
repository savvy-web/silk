/**
 * A real git repository in a scoped temp directory, for the suites that collect changes.
 *
 * Helper code only, not tests.
 */

import { execFileSync } from "node:child_process";
import { Effect, FileSystem } from "effect";

/** What git and `bash` are run with: no configuration of the developer's own, and fixed identities and dates. */
const ENVIRONMENT: Readonly<Record<string, string>> = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	HOME: "/nonexistent",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "a",
	GIT_AUTHOR_EMAIL: "a@example.test",
	GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
	GIT_COMMITTER_NAME: "a",
	GIT_COMMITTER_EMAIL: "a@example.test",
	GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
	GIT_ALLOW_PROTOCOL: "file",
};

export const repositoryEnvironment = ENVIRONMENT;

/** Runs a `bash` script in `directory` and answers what it printed. */
export const shell = (directory: string, script: string): string =>
	execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
		cwd: directory,
		env: { ...ENVIRONMENT },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

/**
 * A repository whose one commit is what `seed` left, in `<root>/workspace`, beside an empty `<root>/temp`.
 */
export const makeRepository = (seed: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-repo-" });
		const workspace = `${root}/workspace`;
		const temp = `${root}/temp`;
		yield* fs.makeDirectory(workspace);
		yield* fs.makeDirectory(temp);
		shell(workspace, `git init -q -b main\n${seed}\ngit add -A\ngit commit -q --allow-empty -m seed`);
		return { workspace, temp, commit: shell(workspace, "git rev-parse HEAD") };
	});
