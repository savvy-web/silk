/**
 * Init command -- bootstrap a repository for \@savvy-web/changesets.
 *
 * Creates the `.changeset/` directory, writes (or patches) `config.json`,
 * and configures markdownlint rules scoped to changeset files. Also provides
 * a `--check` mode for verifying existing configuration without writing.
 *
 * @remarks
 * The init command performs the following steps:
 * 1. Detect the GitHub `owner/repo` slug from the git remote origin URL via
 *    {@link detectGitHubRepo}.
 * 2. Ensure the `.changeset/` directory exists via {@link ensureChangesetDir}.
 * 3. Have `initChangesets` from `@savvy-web/sdk/renovate` write or patch
 *    `.changeset/config.json`, register the custom rules in the base
 *    markdownlint config and write or patch `.changeset/.markdownlint.json`.
 *
 * In `--check` mode, no files are written. Instead the command inspects
 * existing configuration via {@link checkChangesetDir},
 * {@link checkConfig}, {@link checkBaseMarkdownlint}, and
 * {@link checkChangesetMarkdownlint}, reporting any issues as warnings.
 *
 * @remarks
 * `runChangesetInit` backs the changeset step of the unified `savvy init`
 * orchestrator; there is no standalone `savvy changeset init` subcommand.
 *
 * @example
 * ```bash
 * savvy init           # runs the changeset, commit, and lint init steps
 * savvy init --force    # overwrite existing config files and hooks
 * ```
 *
 * @internal
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliDoc, CliExit, Doc, Fmt } from "@effected/cli-kit";
import { TerminalEnv } from "@effected/env";
import { Git, GitRemote } from "@effected/git";
import { Jsonc } from "@effected/jsonc";
import { WorkspaceRoot } from "@effected/workspaces";
import type { FileOutcome } from "@savvy-web/sdk/renovate";
import {
	ACCEPTED_CUSTOM_RULES_ENTRIES,
	CHANGELOG_ENTRY,
	CHANGESET_CONFIG_PATH,
	CHANGESET_MARKDOWNLINT_PATH,
	CUSTOM_RULES_ENTRY,
	LEGACY_CHANGELOG_ENTRIES,
	MARKDOWNLINT_CONFIG_PATHS,
	RULE_NAMES,
	detectLegacyVersionFiles,
	initChangesets,
	legacyVersionFilesWarning,
} from "@savvy-web/sdk/renovate";
import { Changesets } from "@savvy-web/silk-engine";
import { Data, Effect, FileSystem, Option, Path, Result, Schema } from "effect";
import { CommandError } from "../../../internal/command-error.js";
import type { ReportEnv } from "../../../internal/report.js";
import { Report } from "../../../internal/report.js";

const { LegacyVersionFilesSchema } = Changesets;

/**
 * Tagged error raised when an init step fails.
 *
 * @remarks
 * Carries the `step` name (e.g., `".changeset directory"`) and a human-readable
 * `reason` string. The `message` getter combines both for logging.
 *
 * @internal
 */
export class InitError extends Data.TaggedError("InitError")<{
	readonly step: string;
	readonly reason: string;
}> {
	get message() {
		return `Init failed at ${this.step}: ${this.reason}`;
	}
}

/**
 * Detect the `owner/repo` slug from the git remote origin URL.
 *
 * Attempts to parse both HTTPS (`github.com/owner/repo`) and SSH
 * (`github.com:owner/repo`) URL formats. Returns `null` when git is
 * unavailable, no remote is configured, or the URL does not match a
 * GitHub repository pattern.
 *
 * @param cwd - Working directory in which to run `git remote get-url origin`
 * @returns The `owner/repo` string, or `null` on failure
 *
 * @internal
 */
export function detectGitHubRepo(cwd: string): Effect.Effect<string | null, never, Git> {
	return Effect.gen(function* () {
		const git = yield* Git;
		// The kit degrades a missing remote to Option.none; any other failure
		// (not a git repo, git unavailable) degrades here — same null contract
		// as the previous execSync form.
		const url = yield* git.remoteUrl(cwd).pipe(Effect.catch(() => Effect.succeed(Option.none<string>())));
		if (Option.isNone(url)) return null;
		const remote = GitRemote.parse(url.value);
		if (Option.isNone(remote)) return null;
		// A transport helper (`https::https://...`) names its host in the address behind it.
		const form = remote.value._tag === "GitRemoteTransport" ? remote.value.address : remote.value;
		// Only a URL or scp remote names a host; a path remote is never GitHub.
		if (form._tag !== "GitRemoteUrl" && form._tag !== "GitRemoteScp") return null;
		// The authority ends at the first `/`, `?` or `#`, so a user holding one means the parse read past the
		// real host (`https://other.example/path@github.com/...` is other.example, not github.com).
		if (form._tag === "GitRemoteUrl" && form.user !== undefined && /[/?#]/.test(form.user)) return null;
		if (form.host.toLowerCase() !== "github.com") return null;
		const [owner, repo] = GitRemote.repositoryPath(form).split("/");
		return owner && repo ? `${owner}/${repo}` : null;
	});
}

/**
 * Resolve the monorepo workspace root from `cwd` using `WorkspaceRoot` service.
 *
 * Falls back to `cwd` itself when the service is unavailable or no workspace
 * root can be determined.
 *
 * @param cwd - The current working directory to search from
 * @returns An Effect yielding the resolved workspace root path
 *
 * @internal
 */
export function resolveWorkspaceRoot(cwd: string): Effect.Effect<string, never, WorkspaceRoot> {
	return WorkspaceRoot.pipe(
		Effect.flatMap((wr) => wr.find(cwd)),
		Effect.catch(() => Effect.succeed(cwd)),
	);
}

/**
 * Find the first existing markdownlint config file from candidate paths.
 *
 * Searches for `lib/configs/.markdownlint-cli2.jsonc`,
 * `lib/configs/.markdownlint-cli2.json`, `.markdownlint-cli2.jsonc`, and
 * `.markdownlint-cli2.json` (in that order) relative to `root`.
 *
 * @param root - The workspace root directory to search in
 * @returns The relative config path if found, or `null`
 *
 * @internal
 */
export function findMarkdownlintConfig(root: string): string | null {
	for (const configPath of MARKDOWNLINT_CONFIG_PATHS) {
		if (existsSync(join(root, configPath))) return configPath;
	}
	return null;
}

/**
 * Ensure the `.changeset/` directory exists under `root`.
 *
 * Creates the directory recursively if it does not already exist.
 *
 * @param root - The workspace root directory
 * @returns An Effect yielding the absolute path to `.changeset/`, or an
 *   {@link InitError} on failure
 *
 * @internal
 */
export function ensureChangesetDir(root: string): Effect.Effect<string, InitError, FileSystem.FileSystem | Path.Path> {
	return Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const dir = (yield* Path.Path).join(root, ".changeset");
		yield* fs
			.makeDirectory(dir, { recursive: true })
			.pipe(Effect.mapError((error) => new InitError({ step: ".changeset directory", reason: Fmt.describe(error) })));
		return dir;
	});
}

/** The `savvy init` words for what happened to one of the changeset step's files. */
function outcomeLine(outcome: Exclude<FileOutcome, { readonly _tag: "Failed" }>, force: boolean): string {
	const file = outcome.path;
	switch (outcome._tag) {
		case "Created":
		case "Replaced":
			// Under `--force` the line says "Overwrote" for a file that was missing too.
			return `${force ? "Overwrote" : "Created"} ${file}`;
		case "Updated":
			if (file === CHANGESET_CONFIG_PATH) return `Patched changelog in ${file}`;
			return file === CHANGESET_MARKDOWNLINT_PATH ? `Patched rules in ${file}` : `Updated ${file}`;
		case "Unchanged":
			return `${file} is up to date`;
		default:
			return `Warning: ${outcome.reason}`;
	}
}

// ---------------------------------------------------------------------------
// Check functions (--check mode)
// ---------------------------------------------------------------------------

/**
 * Diagnostic from a `--check` run.
 *
 * Each issue identifies the `file` that has a problem and a human-readable
 * `message` describing what is wrong or missing.
 *
 * @internal
 */
export interface CheckIssue {
	readonly file: string;
	readonly message: string;
}

/**
 * Check that the `.changeset/` directory exists under `root`.
 *
 * @param root - The workspace root directory
 * @returns An array of {@link CheckIssue} items (empty when the directory exists)
 *
 * @internal
 */
export function checkChangesetDir(root: string): CheckIssue[] {
	const dir = join(root, ".changeset");
	if (!existsSync(dir)) {
		return [{ file: ".changeset/", message: "directory does not exist" }];
	}
	return [];
}

/**
 * Check that `.changeset/config.json` exists and has the correct changelog entry.
 *
 * Verifies that the `changelog` field points to `\@savvy-web/silk/changelog`
 * (the standalone `\@savvy-web/changelog` package it replaced, the prior silk
 * shim subpath `\@savvy-web/silk/changesets/changelog` and the pre-merge
 * `\@savvy-web/changesets/changelog` are still accepted) and that the embedded
 * `repo` value matches `repoSlug`.
 *
 * @param changesetDir - Absolute path to the `.changeset/` directory
 * @param repoSlug - The expected `owner/repo` GitHub slug
 * @returns An array of {@link CheckIssue} items (empty when config is correct)
 *
 * @internal
 */
export function checkConfig(changesetDir: string, repoSlug: string): CheckIssue[] {
	const configPath = join(changesetDir, "config.json");
	if (!existsSync(configPath)) {
		return [{ file: ".changeset/config.json", message: "file does not exist" }];
	}
	try {
		const config = JSON.parse(readFileSync(configPath, "utf-8"));
		const issues: CheckIssue[] = [];
		const changelog = config.changelog;
		const entry = Array.isArray(changelog) ? changelog[0] : changelog;
		const repo = Array.isArray(changelog) ? changelog[1]?.repo : undefined;

		if (LEGACY_CHANGELOG_ENTRIES.includes(entry)) {
			issues.push({
				file: ".changeset/config.json",
				message: `changelog formatter "${entry}" does not resolve under silk 6; run savvy init to rewrite it to "${CHANGELOG_ENTRY}"`,
			});
		} else if (entry !== CHANGELOG_ENTRY) {
			issues.push({
				file: ".changeset/config.json",
				message: `changelog formatter is "${entry}", expected "${CHANGELOG_ENTRY}"`,
			});
		} else if (repo !== repoSlug) {
			issues.push({
				file: ".changeset/config.json",
				message: `changelog repo is "${repo ?? "(not set)"}", expected "${repoSlug}"`,
			});
		}

		// Validate versionFiles if present
		const options = Array.isArray(changelog) ? changelog[1] : undefined;
		if (options && typeof options === "object" && "versionFiles" in options) {
			const result = Schema.decodeUnknownResult(LegacyVersionFilesSchema)(options.versionFiles);
			if (Result.isFailure(result)) {
				issues.push({
					file: ".changeset/config.json",
					message: "versionFiles config is invalid",
				});
			}
		}

		// Surface deprecation when the config still uses the legacy shape.
		// Reported as a CheckIssue so `init --check` callers (CI gates,
		// postinstall scripts) see it the same way they see other drift.
		if (detectLegacyVersionFiles(config)) {
			issues.push({
				file: ".changeset/config.json",
				message:
					"uses the legacy top-level `versionFiles[]` array (deprecated; removed in 1.0.0). Migrate to `packages[<name>].versionFiles`.",
			});
		}

		return issues;
	} catch {
		return [{ file: ".changeset/config.json", message: "could not parse file" }];
	}
}

/**
 * Check that the base markdownlint config has the `customRules` entry and
 * all CSH rule names registered in its `config` section.
 *
 * @param root - The workspace root directory
 * @returns An array of {@link CheckIssue} items (empty when config is correct)
 *
 * @internal
 */
export function checkBaseMarkdownlint(root: string): CheckIssue[] {
	const foundPath = findMarkdownlintConfig(root);
	if (!foundPath) {
		return [{ file: "markdownlint config", message: `not found (checked ${MARKDOWNLINT_CONFIG_PATHS.join(", ")})` }];
	}

	try {
		const raw = readFileSync(join(root, foundPath), "utf-8");
		const parsed = Effect.runSync(Jsonc.parse(raw)) as Record<string, unknown>;
		const issues: CheckIssue[] = [];

		if (
			!Array.isArray(parsed.customRules) ||
			!(parsed.customRules as string[]).some((r) => ACCEPTED_CUSTOM_RULES_ENTRIES.includes(r))
		) {
			issues.push({
				file: foundPath,
				message: `customRules does not include ${CUSTOM_RULES_ENTRY}`,
			});
		}

		const config = parsed.config as Record<string, unknown> | null;
		if (typeof config !== "object" || config === null) {
			issues.push({
				file: foundPath,
				message: "config section is missing",
			});
		} else {
			for (const rule of RULE_NAMES) {
				if (!(rule in config)) {
					issues.push({
						file: foundPath,
						message: `rule "${rule}" is not configured`,
					});
				}
			}
		}

		return issues;
	} catch {
		return [{ file: foundPath, message: "could not parse file" }];
	}
}

/**
 * Check that `.changeset/.markdownlint.json` exists and has all five CSH
 * rules enabled (`true`).
 *
 * @param changesetDir - Absolute path to the `.changeset/` directory
 * @returns An array of {@link CheckIssue} items (empty when config is correct)
 *
 * @internal
 */
export function checkChangesetMarkdownlint(changesetDir: string): CheckIssue[] {
	const mdlintPath = join(changesetDir, ".markdownlint.json");
	if (!existsSync(mdlintPath)) {
		return [{ file: ".changeset/.markdownlint.json", message: "file does not exist" }];
	}
	try {
		const existing = JSON.parse(readFileSync(mdlintPath, "utf-8"));
		const issues: CheckIssue[] = [];
		for (const rule of RULE_NAMES) {
			if (existing[rule] !== true) {
				issues.push({
					file: ".changeset/.markdownlint.json",
					message: `rule "${rule}" is not enabled`,
				});
			}
		}
		return issues;
	} catch {
		return [{ file: ".changeset/.markdownlint.json", message: "could not parse file" }];
	}
}

/**
 * Run the full init pipeline, failing when a step fails.
 *
 * `@savvy-web/sdk/renovate` writes `config.json` and the markdownlint rules;
 * each of the files is handled even when an earlier one fails, and the run then
 * fails with one {@link CommandError} listing every failed one. `quiet` swallows that
 * failure (and any other) instead.
 *
 * @param opts - The same options the CLI command receives
 * @returns An Effect that performs initialization
 *
 * @internal
 */
export function runChangesetInitOrFail(opts: {
	force: boolean;
	quiet: boolean;
	check: boolean;
}): Effect.Effect<void, CommandError, WorkspaceRoot | Git | FileSystem.FileSystem | Path.Path | ReportEnv> {
	const { force, quiet, check } = opts;
	return Effect.gen(function* () {
		const root = yield* resolveWorkspaceRoot(process.cwd());

		// 1. Detect GitHub repo
		const repo = yield* detectGitHubRepo(root);
		if (!repo && !quiet) {
			yield* Effect.logWarning("could not detect GitHub repo from git remote, using placeholder");
		}

		// --check mode: inspect current state without writing
		if (check) {
			const repoSlug = repo ?? "owner/repo";
			const changesetDir = join(root, ".changeset");
			const issues: CheckIssue[] = [
				...checkChangesetDir(root),
				...checkConfig(changesetDir, repoSlug),
				...checkBaseMarkdownlint(root),
				...checkChangesetMarkdownlint(changesetDir),
			];

			if (issues.length === 0) {
				yield* Report.print([Report.ok("All @savvy-web/changesets config files are up to date")]);
				return;
			}

			yield* Report.print([
				...issues.map((issue) => Report.warn(`${issue.file}: ${issue.message}`)),
				Report.detail('Run "savvy init --force" to fix'),
			]);
			return;
		}

		// 2. Create .changeset/ directory
		yield* ensureChangesetDir(root);
		yield* Report.print([Report.ok("Ensured .changeset/ directory")]);

		// 3. config.json, the base markdownlint config and .changeset/.markdownlint.json
		const outcomes = yield* initChangesets({ root, repository: repo, packageRoots: [], biomeVersion: null }, { force });

		const errors: InitError[] = [];
		for (const outcome of outcomes) {
			if (outcome._tag === "Failed") {
				const step = outcome.kind === "markdownlint" ? "markdownlint config" : outcome.path;
				errors.push(new InitError({ step, reason: outcome.reason }));
				continue;
			}
			yield* Report.print([Report.ok(outcomeLine(outcome, force))]);
			// The one note this file gets is the deprecated `versionFiles[]`: never fatal, the warning names the
			// migration target. It is printed with the file's absolute path, which a person can open.
			if (outcome.path === CHANGESET_CONFIG_PATH && "note" in outcome && outcome.note !== undefined && !quiet) {
				yield* Effect.logWarning(legacyVersionFilesWarning(join(root, CHANGESET_CONFIG_PATH)));
			}
		}

		// Every step ran; fail with what the failing ones said.
		if (errors.length > 0) {
			if (quiet) return;
			return yield* Effect.fail(
				new CommandError({
					message: `changeset init could not finish ${errors.length} step(s)`,
					detail: errors.map((err) => err.message),
					hint: 'Fix the files named above, then re-run "savvy init".',
				}),
			);
		}

		yield* Report.print([Report.ok("Init complete")]);
	}).pipe(
		Effect.catch((error) =>
			quiet
				? Effect.void
				: Effect.fail(
						error instanceof CommandError
							? error
							: CommandError.from(error, {
									message: "changeset init failed",
									hint: 'Fix the problem above, then re-run "savvy init".',
								}),
					),
		),
	);
}

/**
 * Run the changeset init as one step of the orchestrated `savvy init`: a
 * failure is reported, not propagated, so the commit and lint steps still
 * run.
 *
 * @remarks
 * Runs {@link runChangesetInitOrFail}. Its {@link CommandError} is drawn on
 * stderr exactly as the runtime draws a failure (its `CliDoc` document,
 * rendered for the audience; never wrapped off a terminal), exit code 1 is
 * set through `CliExit.set`, and the step succeeds. A caller that wants the
 * failure to end the run calls {@link runChangesetInitOrFail} instead.
 *
 * Exported so the unified `savvy init` orchestrator can invoke the changeset
 * init step directly without going through the CLI command layer.
 *
 * @param opts - The same options the CLI command receives
 * @returns An Effect that never fails
 *
 * @internal
 */
export function runChangesetInit(opts: {
	force: boolean;
	quiet: boolean;
	check: boolean;
}): Effect.Effect<void, never, WorkspaceRoot | Git | FileSystem.FileSystem | Path.Path | CliExit | ReportEnv> {
	return runChangesetInitOrFail(opts).pipe(
		Effect.catchTag("CommandError", (error) =>
			Effect.gen(function* () {
				const terminal = yield* TerminalEnv;
				yield* Doc.print(error[CliDoc](), {
					stream: "stderr",
					...(terminal.stderr.isTerminal ? {} : { width: Number.POSITIVE_INFINITY }),
				});
				yield* CliExit.set(1);
			}),
		),
	);
}
