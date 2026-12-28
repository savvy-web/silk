/**
 * Init command - bootstrap lint-staged configuration.
 *
 * @internal
 */
import type { Block } from "@effected/cli-kit";
import type { WorkspaceCatalogs } from "@effected/workspaces";
import { WorkspaceDiscovery } from "@effected/workspaces";
import type { FileOutcome, LintPreset } from "@savvy-web/sdk/renovate";
import { HUSKY_HOOK_PATH, initLintStaged } from "@savvy-web/sdk/renovate";
import { LIFECYCLE_SCRIPTS_CONFIG_KEY, publishesBuiltLinkDirectory } from "@savvy-web/silk-engine";
import { Effect, FileSystem, Path } from "effect";
import { catalogBiomeVersion } from "../../internal/catalog-biome-version.js";
import type { CommandError } from "../../internal/command-error.js";
import type { FailedOutcome } from "../../internal/managed-files.js";
import { absoluteConfigError, failOnUnhandled, makeExecutable, sectionsLine } from "../../internal/managed-files.js";
import type { ReportEnv } from "../../internal/report.js";
import { Report } from "../../internal/report.js";

/**
 * Every directory a biome config may sit in: the workspace root plus each leaf
 * package the workspace `packages:` patterns enumerate.
 *
 * @remarks
 * `listPackages` already includes the workspace root itself (the entry whose
 * `relativePath` is `"."`), so no extra cwd pass is needed on the happy path.
 *
 * Discovery failing yields an EMPTY list, which the caller reads as "no roots
 * to enumerate — look in the current directory instead".
 *
 * The two ways discovery fails mean different things and are reported differently:
 *
 * - `WorkspaceRootNotFoundError` is the normal shape of a plain single-package
 *   project (no `pnpm-workspace.yaml`, no `workspaces` field). Nothing to say.
 * - Anything else (an unenumerable `packages:` pattern, a leaf manifest missing
 *   a `version`) means leaves exist but could not be enumerated, so the fallback
 *   silently under-scans. That earns a warning.
 *
 * @returns Effect yielding the directories to scan, never failing
 */
function biomeConfigRoots(): Effect.Effect<ReadonlyArray<string>, never, WorkspaceDiscovery> {
	return Effect.gen(function* () {
		const discovery = yield* WorkspaceDiscovery;
		return yield* discovery.listPackages().pipe(
			Effect.map((packages) => packages.map((pkg) => pkg.path)),
			Effect.catchTag("WorkspaceRootNotFoundError", () => Effect.succeed<ReadonlyArray<string>>([])),
			Effect.catch((e) =>
				Effect.as(Effect.logWarning(`Only syncing biome $schema in the current directory: ${e.message}`), []),
			),
		);
	});
}

/**
 * Point out that this workspace needs lifecycle scripts, and how to allow them.
 *
 * @remarks
 * The `savvy-install` hook block skips lifecycle scripts unless the LOCAL git
 * config key authorizes them. A workspace publishing through built link
 * directories cannot survive that default — its own workspace links resolve
 * through directories a `prepare` script produces — so it has to be told.
 *
 * This reports and does not set. Enabling scripts means every later hook-time
 * install may execute code from whatever revision was just checked out, which is
 * a trust decision belonging to the person who owns the checkout, not to a
 * command they ran to write some config files. Setting it for them silently
 * would give back most of what reading the flag from local config bought.
 *
 * Every failure reads as "say nothing": an unreadable or malformed manifest
 * cannot make the notice wrong, only absent.
 *
 * @param roots - The package directories to look in
 * @returns Effect yielding the notice's report lines, empty when none is due
 */
function noticeLifecycleScripts(
	roots: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<Block>, never, FileSystem.FileSystem | Path.Path> {
	return Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		for (const root of roots) {
			const manifest = yield* fs.readFileString(path.join(root, "package.json")).pipe(
				Effect.map((raw) => JSON.parse(raw) as unknown),
				Effect.catch(() => Effect.succeed(undefined)),
			);
			if (publishesBuiltLinkDirectory(manifest)) {
				return [
					Report.warn(
						"This workspace publishes through built link directories, so a hook-time install must run lifecycle scripts.",
						`Allow them with: git config --local ${LIFECYCLE_SCRIPTS_CONFIG_KEY} true`,
					),
				];
			}
		}
		return [];
	});
}

/** The report lines for the markdownlint config, when it was not a failure. */
function markdownlintLines(outcome: FileOutcome, preset: LintPreset): ReadonlyArray<Block> {
	const file = outcome.path;
	const note = "note" in outcome && outcome.note !== undefined ? [Report.warn(`${file}: ${outcome.note}`)] : [];
	switch (outcome._tag) {
		case "Created":
			return [Report.ok(`Created ${file}`)];
		case "Replaced":
			return [Report.ok(`Replaced ${file} (--force)`)];
		case "Updated":
			return [...note, Report.ok(`Updated ${"changes" in outcome ? outcome.changes.join(", ") : ""} in ${file}`)];
		case "Unchanged":
			return note.length > 0 ? note : [Report.ok(`${file}: up-to-date`)];
		default:
			return [Report.ok(`${file}: exists (not managed by ${preset} preset)`)];
	}
}

/** The report lines for one Biome config, under its absolute path; a config with no biomejs.dev `$schema` has none. */
function biomeLines(outcome: FileOutcome, file: string): ReadonlyArray<Block> {
	switch (outcome._tag) {
		case "Updated":
			return [Report.ok(`Updated $schema in ${file}`)];
		case "Unchanged":
			return [Report.ok(`${file}: biome $schema up-to-date`)];
		case "Failed":
			// Advice, not a failure of the step: the hooks and configs do not depend on it.
			return [Report.warn(`Could not sync biome $schema: ${file}: ${outcome.reason}`)];
		default:
			return [];
	}
}

/**
 * Run the full lint init pipeline.
 *
 * Exported so Task B5's unified `savvy init` orchestrator can invoke the
 * lint-staged init step directly without going through the CLI command layer.
 *
 * @remarks
 * `@savvy-web/sdk/renovate` writes the files; this prints a `lint-staged` report
 * section saying what it did and makes the hooks executable. A file it could not
 * handle does not stop the others: the step fails afterwards, naming each. A
 * Biome config it could not handle is a warning only.
 *
 * @param opts - The same options the CLI command receives
 * @returns An Effect that performs initialization
 *
 * @internal
 */
export function runLintInit(opts: {
	force: boolean;
	config: string;
	preset: LintPreset;
}): Effect.Effect<
	void,
	CommandError,
	FileSystem.FileSystem | Path.Path | WorkspaceCatalogs | WorkspaceDiscovery | ReportEnv
> {
	const { force, config, preset } = opts;
	return Effect.gen(function* () {
		if (config.startsWith("/")) {
			return yield* Effect.fail(absoluteConfigError(config));
		}

		yield* Report.print([Report.heading("lint-staged")]);

		const path = yield* Path.Path;
		const root = path.resolve(".");
		const packageRoots = yield* biomeConfigRoots();
		const biome = yield* catalogBiomeVersion;
		const outcomes = yield* initLintStaged(
			{
				root,
				repository: null,
				packageRoots: packageRoots.length > 0 ? packageRoots : [root],
				biomeVersion: biome.version,
			},
			{ force, config, preset },
		);

		const ofKind = (kind: FileOutcome["kind"]) => outcomes.filter((outcome) => outcome.kind === kind);
		const written = ofKind("config").at(0);
		const failed: Array<FailedOutcome> = [];

		for (const outcome of ofKind("hook")) {
			if (outcome._tag === "Failed") {
				failed.push(outcome);
			} else if ("sections" in outcome) {
				yield* makeExecutable(root, outcome.path);
				yield* Report.print([
					Report.ok(outcome.path === HUSKY_HOOK_PATH ? sectionsLine(outcome, force) : `Synced ${outcome.path}`),
				]);
			}
		}

		if (preset !== "minimal") {
			yield* Report.print(yield* noticeLifecycleScripts(packageRoots));
		}

		for (const outcome of ofKind("markdownlint")) {
			if (outcome._tag === "Failed") failed.push(outcome);
			else yield* Report.print(markdownlintLines(outcome, preset));
		}

		for (const outcome of ofKind("biome")) {
			yield* Report.print(biomeLines(outcome, path.join(root, outcome.path)));
		}
		if (biome.problem !== null) {
			yield* Report.print([Report.warn(`Left every biome $schema alone: ${biome.problem}`)]);
		}

		if (written?._tag === "Failed") {
			failed.push(written);
		} else if (written !== undefined) {
			yield* Report.print([
				written._tag === "Kept"
					? Report.warn(`${config} ${written.reason}`)
					: Report.ok(`Created ${config} (preset: ${preset})`),
			]);
		}
		yield* failOnUnhandled("lint-staged", failed);

		yield* Report.print([Report.line(""), Report.ok("lint-staged is ready to use")]);
	});
}
