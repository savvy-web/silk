/**
 * Tests for the base-ref resolver behind every changesets merge-base
 * (`resolveBaseRef` and `gitMergeBase` in `utils/git.ts`).
 *
 * Each test builds a real throwaway repository. Remote-tracking refs are
 * written with `git update-ref`, so no remote, network or fetch is involved:
 * the resolver must prefer `refs/remotes/<remote>/<base>` over a stale local
 * `<base>` and keep a local base that holds the user's own commits.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { Effect, Layer } from "effect";

import { gitMergeBase, resolveBaseRef } from "../../src/changesets/utils/git.js";

const GitLive = Git.layer.pipe(Layer.provide(NodeServices.layer));

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GitFixture.env } }).trim();
}

/** Commit one new file on the current branch and return the new SHA. */
function commit(cwd: string, name: string): string {
	writeFileSync(join(cwd, name), name);
	git(cwd, "add", "-A");
	git(cwd, "commit", "--quiet", "-m", name);
	return git(cwd, "rev-parse", "HEAD");
}

interface Repo {
	readonly dir: string;
	/** The first commit; local `main` sits here. */
	readonly first: string;
	/** The release commit one step ahead of `first`; the remote-tracking ref points here. */
	readonly release: string;
	/** The feature branch tip, branched from `release`. */
	readonly feature: string;
}

const trash: string[] = [];

afterEach(() => {
	while (trash.length > 0) {
		const dir = trash.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * main@first, a release commit on `dev` that the tracking ref `<remote>/main`
 * names, and `feature` branched from the release commit and checked out.
 */
function setup(options: { readonly remote?: string | null } = {}): Repo {
	const dir = mkdtempSync(join(tmpdir(), "resolve-base-"));
	trash.push(dir);
	git(dir, "init", "--quiet", "-b", "main");
	const first = commit(dir, "first");
	git(dir, "checkout", "--quiet", "-b", "dev");
	const release = commit(dir, "release");
	git(dir, "checkout", "--quiet", "-b", "feature");
	const feature = commit(dir, "feature");
	const remote = options.remote === undefined ? "origin" : options.remote;
	if (remote !== null) git(dir, "update-ref", `refs/remotes/${remote}/main`, release);
	return { dir, first, release, feature };
}

const resolve = (cwd: string, base: string) =>
	Effect.gen(function* () {
		const kit = yield* Git;
		return yield* resolveBaseRef(kit, cwd, base);
	}).pipe(Effect.provide(GitLive));
const mergeBase = (cwd: string, base: string) => gitMergeBase(cwd, base).pipe(Effect.provide(GitLive));

describe("resolveBaseRef", () => {
	it.effect("prefers origin/<base> when the local base is behind it", () =>
		Effect.gen(function* () {
			const repo = setup();
			expect(yield* resolve(repo.dir, "main")).toBe("refs/remotes/origin/main");
			expect(yield* mergeBase(repo.dir, "main")).toBe(repo.release);
		}),
	);

	it.effect("uses origin/<base> when the local base does not exist", () =>
		Effect.gen(function* () {
			const repo = setup();
			git(repo.dir, "branch", "-D", "main");
			expect(yield* resolve(repo.dir, "main")).toBe("refs/remotes/origin/main");
			expect(yield* mergeBase(repo.dir, "main")).toBe(repo.release);
		}),
	);

	it.effect("keeps the local base when it is ahead of origin/<base>", () =>
		Effect.gen(function* () {
			const repo = setup();
			// Local main carries a commit the remote lacks, on top of the release commit.
			git(repo.dir, "checkout", "--quiet", "main");
			git(repo.dir, "merge", "--quiet", "--ff-only", repo.release);
			const local = commit(repo.dir, "local-only");
			git(repo.dir, "checkout", "--quiet", "feature");
			expect(yield* resolve(repo.dir, "main")).toBe("main");
			expect(yield* mergeBase(repo.dir, "main")).toBe(repo.release);
			expect(local).not.toBe(repo.release);
		}),
	);

	it.effect("keeps the local base when it has diverged from origin/<base>", () =>
		Effect.gen(function* () {
			const repo = setup();
			git(repo.dir, "checkout", "--quiet", "main");
			commit(repo.dir, "diverged");
			git(repo.dir, "checkout", "--quiet", "feature");
			expect(yield* resolve(repo.dir, "main")).toBe("main");
			// Local intent wins: the merge base is the shared first commit.
			expect(yield* mergeBase(repo.dir, "main")).toBe(repo.first);
		}),
	);

	it.effect("keeps the local base when the repository has no remote-tracking ref", () =>
		Effect.gen(function* () {
			const repo = setup({ remote: null });
			expect(yield* resolve(repo.dir, "main")).toBe("main");
			expect(yield* mergeBase(repo.dir, "main")).toBe(repo.first);
		}),
	);

	it.effect("reads the remote from the base branch's configured upstream", () =>
		Effect.gen(function* () {
			const repo = setup({ remote: "upstream" });
			git(repo.dir, "config", "branch.main.remote", "upstream");
			expect(yield* resolve(repo.dir, "main")).toBe("refs/remotes/upstream/main");
			expect(yield* mergeBase(repo.dir, "main")).toBe(repo.release);
		}),
	);

	it.effect("ignores origin when the configured upstream remote has no tracking ref", () =>
		Effect.gen(function* () {
			const repo = setup();
			git(repo.dir, "config", "branch.main.remote", "upstream");
			expect(yield* resolve(repo.dir, "main")).toBe("main");
		}),
	);

	it.effect("leaves a ref that is not a local branch name untouched", () =>
		Effect.gen(function* () {
			const repo = setup();
			expect(yield* resolve(repo.dir, "origin/main")).toBe("origin/main");
			expect(yield* resolve(repo.dir, repo.first)).toBe(repo.first);
		}),
	);

	it.effect("resolves to the base as given outside a repository", () =>
		Effect.gen(function* () {
			const dir = mkdtempSync(join(tmpdir(), "resolve-base-bare-"));
			trash.push(dir);
			expect(yield* resolve(dir, "main")).toBe("main");
		}),
	);
});
