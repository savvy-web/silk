/**
 * The single rendering surface: every human-readable string this action emits
 * (log lines, headlines and the job summary) is built here, pure and
 * service-free.
 *
 * The invariant: a fact that appears in more than one surface goes through the
 * SAME function, so the surfaces cannot disagree. Markdown is assembled with the
 * kit's `GitHubMarkdown` (escaping, not string-joins), never a hand-rolled
 * markdown helper.
 *
 * One exception, on purpose: `src/setup/` builds its own messages (fixed text, plan values, the host and the kit's
 * own `show` line for an installer failure), because it must stay extractable into a shared package and so may not import this module.
 *
 * @module format
 */

import { CommandNeutralizer, GitHubMarkdown } from "@effected/github-actions";
import type {
	IssuePath,
	OperationResult,
	PathSegment,
	PublishOutcome,
	RunResult,
	UpdateHeld,
	UpdateMove,
	UpdatePeer,
	UpdateReport,
	UpdateStep,
} from "@savvy-web/sdk/plan";
import { MAX_CHANGED_PATHS, MAX_CHANGES_BYTES } from "@savvy-web/sdk/plan";
import { Duration, Option } from "effect";
import type { Inputs } from "./schema/inputs.js";
import type { CacheProblem, CacheRestored, CacheSaved } from "./setup/dependency-cache.js";
import { RESTORE_DEADLINE, SAVE_DEADLINE } from "./setup/dependency-cache.js";

/**
 * The one `Step: X — SKIPPED: reason` shape every skipped step logs, so the
 * log stays a machine-greppable decision record.
 */
export const formatSkipped = (step: string, reason: string): string => `Step: ${step} — SKIPPED: ${reason}`;

/**
 * The decoded inputs, at debug level only: visible when a workflow re-runs
 * with step debugging on, silent otherwise.
 *
 * @remarks
 * An inline plan is shown by its size in UTF-8 bytes, never its content. The
 * token is shown only as set or not set: the line is built from the fields it
 * names, so a secret cannot reach it by being added to {@link Inputs}.
 */
export const formatDecodedInputs = (inputs: Inputs): string => {
	const plan =
		inputs.plan._tag === "Inline"
			? `plan: inline (${new TextEncoder().encode(inputs.plan.json).length} bytes)`
			: `plan-id: ${inputs.plan.planId}; api-url: ${inputs.plan.apiUrl}`;
	return `Decoded inputs: ${plan}; token: ${Option.isSome(inputs.token) ? "set" : "not set"}`;
};

/**
 * The plan phase's detect-headline: which plan was resolved and how much it
 * asks for.
 */
export const formatPlanResolved = (planId: string, operations: number): string =>
	`Plan resolved: ${planId} (${operations} ${operations === 1 ? "operation" : "operations"})`;

/**
 * The checkout phase's detect-headline: the ref and the commit it landed on.
 */
export const formatCheckedOut = (ref: string, sha: string): string => `Checked out ${ref} at ${sha}`;

/** How a built tool's tree is said to have come, in the setup headline. */
const BUILD_ORIGINS = {
	runner: "found on the runner",
	cache: "restored",
	build: "built",
} as const;

/** One finished tool, as the setup headline names it. */
const formatTool = (tool: NonNullable<NonNullable<RunResult["setup"]>["tools"]>[number]): string => {
	switch (tool.kind) {
		case "biome":
			return `biome ${tool.version}${tool.source === "config" ? " (from the repository)" : ""}`;
		case "bats": {
			const libraries = Object.entries(tool.libraries).map(([name, version]) => `${name} ${version}`);
			return `bats ${tool.version}${libraries.length === 0 ? "" : ` (${libraries.join(", ")})`}`;
		}
		case "download":
			return `${tool.name} ${tool.version}`;
		case "build":
			return `${tool.name} ${tool.version} (${BUILD_ORIGINS[tool.origin]})`;
	}
};

/**
 * The setup phase's detect-headline: what was set up, by name and exact
 * version.
 */
export const formatSetUp = (report: NonNullable<RunResult["setup"]>): string => {
	const parts = [
		...report.runtimes.map((runtime) => `${runtime.name} ${runtime.version}`),
		...(report.packageManager === undefined ? [] : [`${report.packageManager.name} ${report.packageManager.version}`]),
		...(report.install === undefined ? [] : [`install (${report.install.mode})`]),
		// The tools in the order they finished, which is the order of the plan's list.
		...(report.tools ?? []).map(formatTool),
	];
	return `Set up ${parts.length === 0 ? "nothing" : parts.join(", ")}`;
};

/**
 * The line the setup phase logs after the dependency cache was asked for the store: how it served the install and,
 * for a hit, the key that matched. A key holds a namespace, a platform, a manager and a version, and no secret.
 */
export const formatCacheRestored = (restored: CacheRestored): string => {
	switch (restored.outcome) {
		case "exact":
			return Option.match(restored.matched, {
				onNone: () => "Dependency cache: exact hit",
				onSome: (key) => `Dependency cache: exact hit on ${key}`,
			});
		case "partial":
			// A hit the service did not name has no key to show: the primary key is not printed as if it were the match.
			return Option.match(restored.matched, {
				onNone: () => "Dependency cache: restored a store, the cache service did not say which entry",
				onSome: (key) => `Dependency cache: restored the newest store from ${key}`,
			});
		case "miss":
			return "Dependency cache: miss, nothing was restored";
		// Only a plan that says `restore: false` is asked and answers this, and `post` still saves its store.
		case "off":
			return "Dependency cache: nothing is restored, the store will be saved if the install succeeds";
	}
};

/**
 * The warning for a cache problem, and what it cost. The operation and the kit's reason (and the HTTP status when the
 * backend answered), nothing the backend said: the whole text is a closed set.
 */
export const formatCacheProblem = (problem: CacheProblem): string => {
	const status = problem.status === undefined ? "" : ` with status ${problem.status}`;
	const what = problem.operation === "key" ? "work out the store's key" : `${problem.operation} the store`;
	const outcome =
		problem.operation === "save" ? "The next run will not find this store." : "The install runs without it.";
	switch (problem.reason) {
		case "timedOut": {
			const deadline = problem.operation === "save" ? SAVE_DEADLINE : RESTORE_DEADLINE;
			return `Dependency cache: the ${problem.operation} timed out after ${Duration.toMinutes(deadline)} minutes and was abandoned. ${outcome}`;
		}
		case "misconfigured":
			return `Dependency cache: could not ${what} (${problem.reason}${status}). The Actions cache is only reachable from a \`uses:\` step, never from \`run:\`. ${outcome}`;
		case "lockfile":
		case "keyTooLong":
		case "invalidKey":
		case "unreachable":
		case "refused":
		case "archiveFailed":
		case "transferFailed":
			return `Dependency cache: could not ${what} (${problem.reason}${status}). ${outcome}`;
		default:
			return problem.reason satisfies never;
	}
};

/** The warning for a store directory that cannot be placed: the step does not touch the cache then. */
export const formatCacheUnlocated = (): string =>
	"Dependency cache: skipped, the store directory cannot be placed because HOME is not set. The install runs without it.";

/**
 * The warning for state `post` saves from that could not be written. The state is written after the restore and
 * again after the install, so whether the store is saved depends on which write failed: it may not be.
 */
export const formatCacheStateUnsaved = (): string =>
	"Dependency cache: the state the post step saves from could not be written, so the store may not be saved.";

/**
 * The warning for state `post` read that is not the state `main` writes for this runner: nothing is saved. The
 * state is foreign text (a command can republish it), so neither its paths nor its key are shown.
 */
export const formatCacheStateForeign = (): string =>
	"Dependency cache: not saved, the recorded state is not one this action wrote. Nothing was saved.";

/** The warning for a state `post` cannot check because the runner's operating system, architecture or `HOME` cannot be read. */
export const formatCacheStateUnchecked = (): string =>
	"Dependency cache: not saved, the runner or its HOME could not be read, so the recorded state could not be checked.";

/** Why a save did nothing, as the line `post` logs. */
const NOT_SAVED: Readonly<Record<Extract<CacheSaved, { readonly _tag: "Skipped" }>["reason"], string>> = {
	notInstalled: "the install did not finish",
	restoredExactly: "the store was restored exactly and has nothing to add",
	emptyStore: "the store directory is empty or missing",
};

/** The line `post` logs for a save: where the store went, or why nothing was saved. */
export const formatCacheSaved = (saved: CacheSaved): string => {
	switch (saved._tag) {
		case "Saved":
			return saved.result === "written"
				? `Dependency cache: wrote the store under ${saved.key}`
				: `Dependency cache: not written, an entry already exists under ${saved.key}`;
		case "Skipped":
			return `Dependency cache: not saved, ${NOT_SAVED[saved.reason]}`;
		case "Failed":
			return formatCacheProblem(saved.problem);
	}
};

/**
 * The line logged before a command runs: `$ ` and the command as it will run, in an operation and in the
 * setup phase's install alike.
 */
export const formatCommandLine = (command: string): string => `$ ${command}`;

/** The warning for an operation marked with `githubToken` when the `token` input is empty. */
export const formatTokenMissing = (operationId: string): string =>
	`Operation ${operationId} asks for the job's token, but the \`token\` input is empty: GITHUB_TOKEN is not set by the action.`;

/**
 * The message of the error that fails a run whose operations did not all
 * succeed: the failed ids, in plan order.
 */
export const formatRunFailed = (failed: ReadonlyArray<string>): string => `Operations failed: ${failed.join(", ")}`;

/** How a dispatched plan's line about a failed verdict ends. */
const REPORTED =
	". The job does not fail: the plan was dispatched, and the verdict is reported to the bot in the result and the run-finished event.";

/**
 * The line a dispatched plan's run logs when operations failed: the job ends without failing, because the
 * verdict is the bot's, read from the result and the `run-finished` event.
 */
export const formatRunFailedReported = (failed: ReadonlyArray<string>): string =>
	`${formatRunFailed(failed)}${REPORTED}`;

/** Why the changes cannot be an artifact, and the path it is about when it is about one. */
export type ArtifactRefusal =
	| {
			readonly reason:
				| "symlink"
				| "submodule"
				| "mode"
				| "executable"
				| "not-a-file"
				| "converted"
				| "not-utf8"
				| "path-not-utf8"
				| "unreadable";
			readonly path: string;
	  }
	| { readonly reason: "too-many-paths" | "too-large" | "scratch" };

/** What is wrong with a path, after the path. */
const ARTIFACT_PATH_REFUSALS: Readonly<Record<Extract<ArtifactRefusal, { readonly path: string }>["reason"], string>> =
	{
		symlink: "is a symbolic link",
		submodule: "is a submodule or a repository of its own",
		mode: "changed its file mode",
		executable: "is a new executable file",
		"not-a-file": "is not a regular file",
		converted: "would be committed with other bytes than it has on disk, by the repository's attributes or filters",
		"not-utf8": "is not UTF-8 text",
		"path-not-utf8": "has a name that is not UTF-8",
		unreadable: "could not be read",
	};

/**
 * Why the changes document was refused. A path is a name a command made and can hold a line break followed by a
 * workflow command, so it is shown through `CommandNeutralizer.quote`, on one line.
 */
export const formatArtifactRefusal = (refusal: ArtifactRefusal): string => {
	switch (refusal.reason) {
		case "too-many-paths":
			return `The changes hold more than ${MAX_CHANGED_PATHS} paths.`;
		case "too-large":
			return `The changes document would be more than ${MAX_CHANGES_BYTES} bytes.`;
		case "scratch":
			return "A temporary directory could not be made under the runner's temp directory.";
		default:
			return `The changes cannot be uploaded: ${CommandNeutralizer.quote(refusal.path)} ${ARTIFACT_PATH_REFUSALS[refusal.reason]}.`;
	}
};

/** A git call that failed: the subcommand and the exit code, never what git printed. */
export const formatGitFailed = (subcommand: string, code?: number): string =>
	`Collecting the changes failed: git ${subcommand} ${code === undefined ? "could not be run" : `exited with code ${code}`}.`;

/** A failed upload: the kit's closed reason and the status, never an address or anything the service said. */
export const formatUploadFailed = (name: string, reason: string, status?: number): string =>
	`Cannot upload the artifact ${name}: ${reason}${status === undefined ? "" : ` (status ${status})`}.`;

/** The run attempt, which names the upload, could not be read from the runner's environment. */
export const formatRunAttemptUnread = (): string =>
	"Cannot upload the artifacts: GITHUB_RUN_ATTEMPT could not be read.";

/** The document could not be written under the runner's temp directory. */
export const formatWriteFailed = (): string =>
	"The changes document could not be written under the runner's temp directory.";

/** Packing has nowhere to work: a directory or a file under the runner's temp directory could not be made. */
export const formatPackingUnwritable = (): string =>
	"The packages could not be packed: a file could not be made under the runner's temp directory.";

/** The npm the plan pins could not be installed; `message` is the installer's sentence. */
export const formatPinnedNpmUnavailable = (message: string): string => `The packages could not be packed. ${message}`;

/** An artifact of source packages in a run that set nothing up: the plan's decoder refuses such a plan. */
export const formatPackingUnprepared = (): string => "The packages could not be packed: setup installed no runtime.";

/** A packed package. */
export const formatPackagePacked = (
	name: string,
	version: string,
	files: ReadonlyArray<{ readonly size: number }>,
): string =>
	`Packed ${name}@${version}: ${files.length} files, ${files.reduce((total, file) => total + file.size, 0)} bytes`;

/** A package that was not packed. */
export const formatPackageNotPacked = (name: string, version: string, reason: string): string =>
	`Not packed: ${name}@${version}: ${reason}`;

/** What npm printed when it could not pack: the text of one warning annotation, printed past Effect's logger. */
export const formatNpmOutput = (name: string, output: string): string => `npm could not pack ${name}:\n${output}`;

/** What stopped one package from being packed, beyond its closed reason. */
export const formatPackingError = (name: string, detail: string): string => `Cannot pack ${name}: ${detail}`;

/** A built manifest that names a tag to publish as. */
export const formatPublishConfigTag = (name: string): string =>
	`Cannot pack ${name}: the built manifest sets publishConfig.tag. Remove it: a release is published as latest, and npm stops refusing to move latest to a lower version when a tag is named.`;

/** A peer of the release that orders nothing. */
export const formatPeerLeftOut = (name: string, peer: string): string =>
	`The peer dependency of ${name} on ${peer} does not order the release: keeping it would close a circle.`;

/** A documentation bundle whose manifest is not a JSON object, so it gets no pointer to the SBOM. */
export const formatDocumentationUnpointed = (name: string): string =>
	`The documentation bundle's manifest of ${name} could not be read, so it does not point at the SBOM.`;

/** A dry run uploads nothing. */
export const formatDryRun = (packages: number): string =>
	`Dry run: ${packages} ${packages === 1 ? "package" : "packages"} packed and checked, nothing uploaded`;

/** A packed release uploads nothing when a package of it failed. */
export const formatPackingFailed = (
	failed: ReadonlyArray<{ readonly name: string; readonly reason?: string }>,
): string =>
	`Packages not packed: ${failed.map(({ name, reason }) => `${name} (${reason})`).join(", ")}. Nothing was uploaded`;

/**
 * The line a dispatched plan's run logs when a package failed: as for operations, the job does not fail.
 */
export const formatPackingReported = (
	failed: ReadonlyArray<{ readonly name: string; readonly reason?: string }>,
): string => `${formatPackingFailed(failed)}${REPORTED}`;

/** The line logged for the uploaded files of a packed release. */
export const formatPackagesUploaded = (name: string, files: number, bytes: number): string =>
	`Uploaded the artifact ${name}: ${files} ${files === 1 ? "file" : "files"}, ${bytes} bytes`;

/** The packed files could not be had. `why` is this action's own words and a status, never anything a server said. */
export const formatDownloadFailed = (why: string): string =>
	`Cannot publish: the artifact could not be downloaded, ${why}. Nothing was published.`;

/** Publishing has nowhere to work: npm's directory or files could not be made under the runner's temp directory. */
export const formatPublishUnwritable = (): string =>
	"Cannot publish: a file could not be made under the runner's temp directory. Nothing was published.";

/** A tarball that is missing from the artifact or is not the one the plan names. */
export const formatFileDiffers = (name: string, file: string): string =>
	`Not publishing ${name}: the artifact's ${file} is missing or has another digest than the plan's.`;

/** A registry that gave no answer, with the kit's message: a status or what failed, with no credential in it. */
export const formatRegistryUnreadable = (name: string, version: string, registry: string, message: string): string =>
	`Could not read ${name}@${version} on ${registry}: ${message}`;

/** What npm printed when it could not publish: the text of one warning annotation, printed past Effect's logger. */
export const formatNpmPublishOutput = (name: string, registry: string, output: string): string =>
	`npm could not publish ${name} to ${registry}:\n${output}`;

/** No credential from the job's identity could be made for a listed registry, so npm was not run. */
export const formatNoIdentity = (name: string, registry: string, message: string): string =>
	`Cannot publish ${name} to ${registry}: the job's identity could not be used. ${message} The publishing job needs \`permissions: id-token: write\`.`;

/** The credential was made and npm's user configuration could not be written, so npm was not run. */
export const formatCredentialUnwritable = (name: string, registry: string, message: string): string =>
	`Cannot publish ${name} to ${registry}: the credential could not be written to npm's configuration. ${message}`;

/** A target asks for provenance on a registry that gets the job's identity, which is published to without it. */
export const formatNoProvenance = (name: string, registry: string): string =>
	`${name} is published to ${registry} without provenance: a registry in identity-registries gets none.`;

/** What npm refuses on other registries, checked here because npm cannot read this one with its credential. */
export const formatLatestIsHigher = (name: string, registry: string, latest: string, version: string): string =>
	`Cannot publish ${name}@${version} to ${registry}: latest there is ${latest}, which is higher, and latest is never moved back.`;

/** A `latest` or a version that is not one, so the two have no order. Nothing is published. */
export const formatVersionsNotCompared = (name: string, registry: string, latest: string, version: string): string =>
	`Cannot publish ${name}@${version} to ${registry}: latest there is ${latest}, and the two cannot be compared as versions.`;

/** One package on one registry, as the log says it. */
export const formatPublishOutcome = (outcome: PublishOutcome): string =>
	`${outcome.name}@${outcome.version} on ${outcome.registry}: ${outcome.conclusion}${outcome.reason === undefined ? "" : ` (${outcome.reason})`}`;

/** Packages that are not on their registries. */
export const formatPublishFailed = (failed: ReadonlyArray<PublishOutcome>): string =>
	`Not published: ${failed.map(({ name, registry, reason }) => `${name} on ${registry} (${reason})`).join(", ")}`;

/**
 * The line a dispatched plan's run logs when a package was not published: as for operations, the job does not fail.
 */
export const formatPublishReported = (failed: ReadonlyArray<PublishOutcome>): string =>
	`${formatPublishFailed(failed)}${REPORTED}`;

/** The line logged for an uploaded artifact. */
export const formatArtifactUploaded = (name: string, paths: number, bytes: number): string =>
	`Uploaded the artifact ${name}: ${paths} ${paths === 1 ? "path" : "paths"}, ${bytes} bytes`;

/**
 * The post-phase duration line.
 */
export const formatDurationLine = (elapsedMs: number): string =>
	`Action completed in ${(elapsedMs / 1000).toFixed(2)}s`;

/**
 * A duration for a person: whole milliseconds below one second, otherwise
 * seconds to one decimal. It stays in seconds past a minute (`125.3 s`).
 *
 * @remarks
 * Rounds to a whole millisecond first, so `999.6` is `1.0 s` and never
 * `1000 ms`. The seconds rounding is `toFixed(1)`: `59999` is `60.0 s`.
 */
export const formatDuration = (ms: number): string => {
	const whole = Math.round(ms);
	return whole < 1000 ? `${whole} ms` : `${(whole / 1000).toFixed(1)} s`;
};

/**
 * One operation as a log line: `<name>: <conclusion>`, with ` (exit <code>)`
 * when there is a code (zero is a code).
 */
export const operationLine = (result: OperationResult, name: string): string =>
	`${name}: ${result.conclusion}${result.exitCode === undefined ? "" : ` (exit ${result.exitCode})`}`;

/**
 * The warning logged when the job summary could not be written.
 */
export const formatSummaryDegraded = (message: string): string => `Job summary degraded to a warning: ${message}`;

/**
 * The run summary: a heading with the run's conclusion, a table of the packages that were not packed, each with its
 * reason, when there are any, a table of every package and registry of a publish with how it ended, and, when any operation ran or was skipped, a table with one row per operation.
 *
 * @remarks
 * `names` maps an operation id to its display name; an id with no entry is
 * shown as itself. A name comes from the plan, which is not ours to trust as
 * markdown, so it is rendered as inline code: `GitHubMarkdown` widens the
 * delimiter around a backtick, shows markup literally, and escapes a pipe so
 * it cannot shift the columns. `Exit` is empty when there is no code.
 */
export const buildRunSummary = (result: RunResult, names: Readonly<Record<string, string>>): string => {
	const heading = GitHubMarkdown.heading(`Silk: ${result.conclusion}`);
	const unpacked = (result.packages ?? []).filter((each) => each.conclusion === "failed");
	const tables =
		unpacked.length === 0
			? []
			: [
					GitHubMarkdown.table(
						["Package", "Version", "Not packed"],
						unpacked.map((each) => [GitHubMarkdown.code(each.name), each.version, each.reason ?? ""]),
					),
				];
	if (result.publish !== undefined) {
		tables.push(
			GitHubMarkdown.table(
				["Package", "Version", "Registry", "Published"],
				result.publish.map((each) => [
					GitHubMarkdown.code(each.name),
					each.version,
					GitHubMarkdown.code(each.registry),
					each.reason === undefined ? each.conclusion : `${each.conclusion} (${each.reason})`,
				]),
			),
		);
	}
	if (result.operations.length === 0) {
		return [heading, ...tables].join("\n\n");
	}
	const rows = result.operations.map((operation) => [
		GitHubMarkdown.code(names[operation.id] ?? operation.id),
		operation.conclusion,
		operation.exitCode === undefined ? "" : String(operation.exitCode),
		formatDuration(operation.durationMs),
	]);
	return [
		heading,
		...tables,
		GitHubMarkdown.table(["Operation", "Conclusion", "Exit", "Duration"], rows),
		...result.operations.flatMap((operation) =>
			operation.update === undefined ? [] : updateSections(operation.update),
		),
	].join("\n\n");
};

/** The name of an update's step, with the script of an `after` step. */
const stepName = (step: UpdateStep): string => (step.script === undefined ? step.step : `${step.step} ${step.script}`);

/**
 * What the job summary says of an update: what moved, what was held, the steps that did not succeed with what each
 * printed, and what the changes keep or leave out. Names come from the repository and are shown as code.
 */
const updateSections = (report: UpdateReport): ReadonlyArray<string> => {
	const code = GitHubMarkdown.code;
	const failed = report.steps.filter((step) => step.conclusion === "failure" || step.conclusion === "timed_out");
	return [
		report.moves.length === 0
			? GitHubMarkdown.text(formatUpdateNothingMoved())
			: GitHubMarkdown.table(
					["Moved", "Kind", "From", "To"],
					report.moves.map((move) => [code(move.name), move.kind, code(move.from), code(move.to)]),
				),
		...(report.held.length === 0
			? []
			: [
					GitHubMarkdown.table(
						["Held", "Kind", "Current", "Newest", "Why"],
						report.held.map((held) => [
							code(held.name),
							held.kind,
							code(held.current),
							held.newest === undefined ? "" : code(held.newest),
							held.reason,
						]),
					),
				]),
		...(report.peers === undefined
			? []
			: [formatUpdatePeers({ ...report.peers, omitted: report.omitted?.peers ?? 0 }, code)]),
		...failed.flatMap((step) => [
			GitHubMarkdown.heading(`Step ${stepName(step)}: ${step.conclusion}`, 3),
			...(step.output === undefined ? [] : [GitHubMarkdown.codeBlock(step.output, "text")]),
		]),
		...(report.leftOut === undefined
			? []
			: [
					GitHubMarkdown.heading("Left out of the changes", 3),
					GitHubMarkdown.list(report.leftOut.map((path) => code(path))),
				]),
		...(report.exclusionsAdded === undefined
			? []
			: [
					GitHubMarkdown.heading("Added to minimumReleaseAgeExclude", 3),
					GitHubMarkdown.list(report.exclusionsAdded.map((entry) => code(entry))),
				]),
	];
};

/** One move of an update, in the log. */
export const formatUpdateMove = (move: UpdateMove): string =>
	`Moved ${move.kind} ${move.name} from ${move.from} to ${move.to}`;

/** One entry an update did not move, in the log. */
export const formatUpdateHeld = (held: UpdateHeld): string =>
	`Held ${held.kind} ${held.name} at ${held.current}: ${held.reason}${held.newest === undefined ? "" : ` (newest ${held.newest})`}`;

/** The log line of an update where no file changed. */
export const formatUpdateNothingMoved = (): string => "Nothing moved.";

/** What the report could not hold. */
export const formatUpdateOmitted = (moves: number, held: number): string =>
	`The report holds no more entries: ${moves} moves and ${held} held entries are not listed.`;

/** A part of the repository an update could not read. */
export const formatUpdateUnknown = (unknown: { readonly part: string; readonly detail: string }): string =>
	`Not read: ${unknown.part}: ${unknown.detail}`;

/** What a part that could not be read puts in doubt, as a note of the report. */
export const formatUpdateDoubt = (part: "config-dependency-hooks" | "npm-settings"): string =>
	({
		"config-dependency-hooks":
			"The config dependency hooks were not read: their catalogs and release-age exemptions are unknown, so a too-young hold may be wrong.",
		"npm-settings": "The npm settings were not read: no registry was asked, so dependencies are held as unreadable.",
	})[part];

/** Config dependencies the operation names and the repository does not declare. */
export const formatUpdateUnmatched = (names: ReadonlyArray<string>): string =>
	`The repository has no config dependency the plan names: ${names.join(", ")}`;

/** The files written before writing the moves stopped. */
export const formatUpdatePartlyWritten = (files: ReadonlyArray<string>): string =>
	`Written before it stopped: ${files.join(", ")}`;

/** How one step of an update ended, in the log. */
export const formatUpdateStepLine = (step: UpdateStep): string => `Update step ${stepName(step)}: ${step.conclusion}`;

/**
 * What an update did to the required peer dependencies, on one line.
 *
 * @param name - How a name or a range from the repository is shown; the job summary shows each as code.
 */
export const formatUpdatePeers = (
	peers: { readonly checked: boolean; readonly added: ReadonlyArray<UpdatePeer>; readonly omitted: number },
	name: (value: string) => string = (value) => value,
): string => {
	if (!peers.checked) return "Peers: not compared, so an unmet peer the update added is not known.";
	const count = peers.added.length + peers.omitted;
	if (count === 0) return "Peers: the update added no unmet required peer.";
	const listed = peers.added.map(
		(peer) =>
			`${name(peer.dependency)} ${name(peer.wanted)} in ${name(peer.importer)} (found ${peer.found === undefined ? "none" : name(peer.found)})`,
	);
	if (peers.omitted > 0) listed.push(`${peers.omitted} not listed`);
	return `Peers: the update added ${count} unmet required ${count === 1 ? "peer" : "peers"}: ${listed.join(", ")}`;
};

/** A reading of an update's peers that is not a whole answer, on one line. */
export const formatUpdatePeersUnchecked = (when: "before" | "after", why: string): string =>
	`The peers ${when} the update could not be checked: ${why.replace(/\s+/g, " ")}`;

/** The most paths a plan failure lists; the rest are counted. */
const MAX_PATHS = 5;

/** What a path reads as when the plan is not even an object. */
const PLAN_ITSELF = "the plan itself";

const formatSegment = (segment: PathSegment): string => {
	switch (segment._tag) {
		case "Key":
			return segment.name;
		case "Index":
			return String(segment.index);
		case "Other":
			return CommandNeutralizer.quote(segment.name);
	}
};

/**
 * Where a plan failed to decode, as plain text: the contract's key names and
 * array indexes joined by dots, and a key the contract does not define quoted by
 * the kit's `CommandNeutralizer.quote`, so nothing the plan wrote can break the
 * line or read as anything but characters (`operations.0.env."FOO"`). `quote`
 * is a JSON string with every invisible character, and the `[` of every `##[`,
 * spelled as a \uXXXX escape, so a key reads back exactly. It is applied once:
 * it is not idempotent. The text is for the failure line and the log; the kit's
 * logger neutralizes an `Info` line, and its failure line escapes `%` and line
 * endings.
 */
export const formatPlanPath = (path: IssuePath): string =>
	path.length === 0 ? PLAN_ITSELF : path.map(formatSegment).join(".");

/** The sentence that lists the failing paths, each shown by `render`, bounded. */
const planInvalidSentence = (paths: ReadonlyArray<IssuePath>, render: (path: IssuePath) => string): string => {
	if (paths.length === 0) {
		return "The plan is not valid.";
	}
	const shown = paths.slice(0, MAX_PATHS).map(render).join(", ");
	return `The plan is not valid at ${paths.length > MAX_PATHS ? `${shown} and ${paths.length - MAX_PATHS} more` : shown}.`;
};

/** The sentence for a plan that did not decode, in plain text: `The plan is not valid at a, b and 3 more.` */
export const formatPlanInvalid = (paths: ReadonlyArray<IssuePath>): string =>
	planInvalidSentence(paths, formatPlanPath);

/**
 * The same sentence as Markdown, for the job summary: each path is inline
 * code. A key from the plan is not ours to trust as Markdown. Inline code
 * shows it literally (the delimiter widens around a backtick, markup and a
 * pipe stay text, a line ending becomes a space) and, unlike
 * `GitHubMarkdown.text`, no `@mention`, issue reference or `:emoji:` in it is
 * linked afterwards.
 */
export const formatPlanInvalidMarkdown = (paths: ReadonlyArray<IssuePath>): string =>
	planInvalidSentence(paths, (path) => (path.length === 0 ? PLAN_ITSELF : GitHubMarkdown.code(formatPlanPath(path))));

/** The part of a plan failure the job summary reads. */
export interface PlanFailure {
	/** The failure's own sentence, fixed text plus a status or an issuer literal. */
	readonly message: string;
	/** Where the plan failed to decode, when it was JSON. */
	readonly paths?: ReadonlyArray<IssuePath> | undefined;
}

/**
 * The job summary of a run whose plan could not be resolved: the heading, then
 * why.
 *
 * @remarks
 * A failure carrying paths is a plan that did not decode, and the sentence is
 * rebuilt from them as Markdown ({@link formatPlanInvalidMarkdown}), since a
 * key from the plan must not be read as Markdown. Any other failure's message
 * is fixed text plus a status, an issuer literal or the contract's key names,
 * never text from the plan or the bot, so it goes in as it is.
 */
export const buildPlanFailedSummary = (failure: PlanFailure): string =>
	[
		GitHubMarkdown.heading("Silk: failure"),
		failure.paths === undefined || failure.paths.length === 0
			? failure.message
			: formatPlanInvalidMarkdown(failure.paths),
	].join("\n\n");

/** A file an update rests on that could not be read. */
export const formatUpdateReadFailed = (what: "manifests" | "workspace" | "settings", cause: string): string =>
	`The update could not read the repository's ${{ manifests: "package manifests", workspace: "pnpm-workspace.yaml", settings: "pnpm settings" }[what]}: ${cause}`;

/** A file an update could not write. */
export const formatUpdateWriteFailed = (file: string, cause: string): string =>
	`The update could not write ${file}: ${cause}`;

/** The Biome an update's scripts run with from here on. */
export const formatUpdateBiomeMoved = (version: string): string =>
	`The after scripts run with Biome ${version}, which the repository now states.`;

/** Why the scripts ran with the Biome `setup` installed: `stated` is the newer one, when it could be read. */
export const formatUpdateBiomeKept = (kept: string, stated: string | undefined): string =>
	`The after scripts ran with Biome ${kept}, because ${
		stated === undefined
			? "no version could be read from the repository's Biome configuration"
			: `Biome ${stated}, which the repository now states, could not be installed`
	}.`;

/** Why an update could not start on what the run prepared. */
export const formatUpdateUnprepared = (): string =>
	"The update needs a checkout and a package manager, and has not both.";
