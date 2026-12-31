/**
 * The `update` operation, run from the checkout to the report: resolve (read the repository, choose the versions,
 * write them), install, renovate, changesets, the `after` scripts and collect.
 *
 * @remarks
 * **A failed step does not lose what the others did.** It never fails: each step answers its own conclusion. After a
 * failed install the renovation and the scripts are skipped, the changesets are still written. A repository where
 * nothing moved is not installed, so it has no changeset and no script, only the renovation. A step past the
 * operation's `timeoutSeconds` concludes `timed_out` and every later step is skipped; what differs is still collected,
 * which no limit bounds.
 *
 * **The workspace services are built per reader**, after what each reads was written: the kit memoizes catalogs.
 *
 * **The unmet peers are read twice** (`peers.ts`), before anything is written and, where the install passed, after the
 * last that may write, the scripts included. Each reading is outside any step: one that fails or runs out of time makes
 * the report say they were not compared, as does uploading what was collected before the scripts.
 *
 * **What differs is collected twice** when there are scripts, before them and after them: when only the second
 * collection is refused, the first is what is uploaded and the last script that ran is reported failed. Paths under
 * `.github/` are left out of both and named in the report.
 *
 * @module update/run
 */

import type { ActionState, PackageManagerInstaller, ToolInstaller } from "@effected/github-actions";
import type { NpmRegistry } from "@effected/npm";
import { PackageJsonFile } from "@effected/package-json";
import { Workspaces } from "@effected/workspaces";
import type {
	ChangesDocument,
	OperationConclusion,
	PlanCache,
	UpdateHeld,
	UpdateMove,
	UpdateOperation,
	UpdateStep as UpdateStepType,
} from "@savvy-web/sdk/plan";
import {
	MAX_UPDATE_PATHS,
	MAX_UPDATE_PATH_BYTES,
	OperationResult,
	UpdateReport,
	UpdateStep,
} from "@savvy-web/sdk/plan";
import type { FileSystem, Path, Redacted, Stdio } from "effect";
import { Duration, Effect, Option, Result } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { collectChangesLeaving } from "../artifacts/changes.js";
import {
	formatUpdateDoubt,
	formatUpdateHeld,
	formatUpdateMove,
	formatUpdateNothingMoved,
	formatUpdateOmitted,
	formatUpdatePartlyWritten,
	formatUpdatePeers,
	formatUpdateStepLine,
	formatUpdateUnknown,
	formatUpdateUnmatched,
} from "../format.js";
import type { DependencyCache } from "../setup/dependency-cache.js";
import type { Host } from "../setup/host.js";
import type { StepOutput } from "../steps/step-output.js";
import { knownSecrets, makeStepOutput, skippedStep, updateStep } from "../steps/step-output.js";
import { runAfter } from "./after.js";
import { apply } from "./apply.js";
import { changesetsLayer, runChangesets } from "./changesets.js";
import { runInstall } from "./install.js";
import { BIOME, readInventory } from "./inventory.js";
import { comparePeers, readPeers } from "./peers.js";
import { runRenovate } from "./renovate.js";
import type { Resolution } from "./resolve.js";
import { resolve } from "./resolve.js";
import { cutList, reportText } from "./text.js";
import type { Toolchain } from "./toolchain.js";
import { keepUpdateStore, pnpmCommand, refreshBiome, restoreUpdateStore } from "./toolchain.js";

/** The contract's bound of one note. */
const MAX_NOTE_LENGTH = 256;

/** What an update runs against. */
export interface UpdateContext {
	readonly workspace: string;
	/** The runner's temp directory. */
	readonly tempDirectory: string;
	/** The action's whole environment. */
	readonly environment: Readonly<Record<string, string>>;
	/** `RUNNER_OS`. */
	readonly os: string;
	readonly host: Host;
	/** The checked-out commit. */
	readonly commit: string;
	/** The plan's `cache`. */
	readonly cache?: PlanCache | undefined;
	/** The pnpm and Node `setup` installed. */
	readonly toolchain: Toolchain;
	/** The plan's Turbo variables, or nothing. */
	readonly turboEnvironment: Readonly<Record<string, string>>;
	/** What `setup` and the plan add to a command's environment. */
	readonly setupEnvironment: Readonly<Record<string, string>>;
	/** The job's token. */
	readonly token: Option.Option<Redacted.Redacted<string>>;
}

/** What an update did. */
export interface UpdateOutcome {
	/** The operation's result, with its report. */
	readonly result: OperationResult;
	/** What is to be uploaded; absent when it could not be collected. A document with no file is nothing to upload. */
	readonly changes?: ChangesDocument;
}

/** A path the report can name: the contract's pattern of a path under `.github/`. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the contract refuses the control characters.
const NAMEABLE = /^\.github\/[^\u0000-\u001f"\\\ud800-\udfff]+$/u;

const underGithub = (path: string): boolean => path.startsWith(".github/");

/** The paths left out, as the report holds them. */
const namedLeftOut = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
	cutList(
		paths.filter((path) => NAMEABLE.test(path) && Buffer.byteLength(path) <= MAX_UPDATE_PATH_BYTES),
		MAX_UPDATE_PATHS,
	).kept;

/** The conclusion of the whole operation: a time limit says more than a failure. */
const conclusionOf = (steps: ReadonlyArray<UpdateStepType>): OperationConclusion => {
	if (steps.some((step) => step.conclusion === "timed_out")) return "timed_out";
	return steps.some((step) => step.conclusion === "failure") ? "failure" : "success";
};

/** `step` as a failed one that also says `message`. A step that ran out of time stays `timed_out`. */
const failedWith = (step: UpdateStepType, message: string, secrets: ReadonlyArray<string>): UpdateStepType => {
	const output = makeStepOutput(secrets);
	if (step.output !== undefined) output.line(step.output);
	output.line(message);
	const text = output.text();
	return new UpdateStep({
		step: step.step,
		...(step.script === undefined ? {} : { script: step.script }),
		conclusion: step.conclusion === "timed_out" ? "timed_out" : "failure",
		...(step.exitCode === undefined ? {} : { exitCode: step.exitCode }),
		durationMs: step.durationMs,
		...(text === undefined ? {} : { output: text }),
	});
};

/** Runs the operation. Never fails. */
export const runUpdate = (
	operation: UpdateOperation,
	context: UpdateContext,
): Effect.Effect<
	UpdateOutcome,
	never,
	| ActionState
	| ChildProcessSpawner.ChildProcessSpawner
	| DependencyCache
	| FileSystem.FileSystem
	| HttpClient.HttpClient
	| NpmRegistry
	| PackageManagerInstaller
	| Path.Path
	| Stdio.Stdio
	| ToolInstaller
> =>
	Effect.gen(function* () {
		const { workspace, environment, host, tempDirectory } = context;
		const timeoutSeconds = operation.timeoutSeconds;
		const turbo = context.cache?.turbo?.token;
		const holding = {
			environment,
			tokens: Option.toArray(context.token),
			...(turbo === undefined ? {} : { turbo }),
		};
		/** The values taken out of every step's output; the repository's registry credentials join them once read. */
		let secrets = knownSecrets(holding);
		const steps: Array<UpdateStepType> = [];
		const timedOut = () => steps.some((step) => step.conclusion === "timed_out");

		// Before any edit: the store is keyed by the manager and the lockfile as they were checked out.
		const store = yield* restoreUpdateStore(context.cache, context.toolchain.manager, {
			workspace,
			host,
			environment,
		});
		/**
		 * What a replay of the config dependency hooks adds to pnpm's environment. It fetches a version the repository
		 * already states, into a scratch workspace that has none of the repository's release-age settings.
		 */
		const replay = { ...store.environment, pnpm_config_minimum_release_age: "0" };
		/** The workspace services, built anew for each reader, over the pnpm that reader has. */
		const workspaces = (toolchain: Toolchain) =>
			Workspaces.layerWithConfigDependenciesSubprocess({
				cwd: workspace,
				pnpm: { command: pnpmCommand(toolchain), env: replay },
			});

		/** The required unmet peers as the repository now is. Fails nothing, and ends within `readPeers`'s bound. */
		const peersNow = (when: "before" | "after", toolchain: Toolchain) =>
			readPeers(workspace, when, timeoutSeconds).pipe(Effect.provide(workspaces(toolchain), { local: true }));
		// Before anything is written.
		const peersBefore = yield* peersNow("before", context.toolchain);

		// Resolve: what the repository states, what moves, and the moves written.
		let resolution: Resolution | undefined;
		let heldBack: ReadonlyArray<UpdateHeld> = [];
		let moves: ReadonlyArray<UpdateMove> = [];
		let changed: ReadonlyArray<string> | undefined;
		/** What could not be found out, for the report. */
		const notes: Array<string> = [];
		/** The files written, named where writing them stopped halfway. */
		const written: Array<string> = [];
		let current = makeStepOutput(secrets);
		const resolving: StepOutput = {
			channel: (watch) => current.channel(watch),
			line: (text) => current.line(text),
			text: () => current.text(),
		};
		steps.push(
			yield* updateStep(
				{ step: "resolve", output: resolving, timeoutSeconds },
				Effect.gen(function* () {
					const inventory = yield* readInventory(workspace, {
						env: { ...environment, ...store.environment },
						platform: host.platform,
					}).pipe(Effect.provide(workspaces(context.toolchain), { local: true }));
					const npm = Result.getOrUndefined(inventory.npm);
					secrets = knownSecrets({ ...holding, ...(npm === undefined ? {} : { npm }) });
					current = makeStepOutput(secrets);
					for (const unknown of inventory.unknown) {
						yield* Effect.logWarning(formatUpdateUnknown(unknown));
						notes.push(formatUpdateDoubt(unknown.part));
					}
					resolution = yield* resolve(inventory, operation);
					heldBack = resolution.held;
					if (resolution.unmatched.length > 0) {
						const unmatched = formatUpdateUnmatched(resolution.unmatched);
						yield* Effect.logWarning(unmatched);
						notes.push(reportText(unmatched, MAX_NOTE_LENGTH));
					}
					for (const failed of resolution.failed) {
						current.line(`${failed.kind} ${failed.name}: ${failed.reason}: ${failed.detail}`);
					}
					if (resolution.failed.length > 0) yield* Effect.logWarning(current.text() ?? "");
					changed = yield* apply(workspace, resolution, (file) => written.push(file)).pipe(
						Effect.provide(PackageJsonFile.layer),
					);
					moves = resolution.moves;
					return { conclusion: resolution.failed.length === 0 ? ("success" as const) : ("failure" as const) };
				}),
			),
		);

		if (changed === undefined && written.length > 0) {
			steps[0] = failedWith(steps[0] as UpdateStep, formatUpdatePartlyWritten(written), secrets);
		}
		for (const move of moves) yield* Effect.logInfo(formatUpdateMove(move));
		for (const each of heldBack) yield* Effect.logInfo(formatUpdateHeld(each));
		if (resolution !== undefined && resolution.omitted.moves + resolution.omitted.held > 0) {
			yield* Effect.logWarning(formatUpdateOmitted(resolution.omitted.moves, resolution.omitted.held));
		}
		if (changed?.length === 0) yield* Effect.logInfo(formatUpdateNothingMoved());

		// Install, only when a file changed. A repository that could not be read or written has nothing to install.
		let toolchain = context.toolchain;
		let exclusionsAdded: ReadonlyArray<string> | undefined;
		let install = skippedStep({ step: "install" });
		if (changed !== undefined && !timedOut()) {
			const installed = yield* runInstall({
				changed,
				moves,
				current: context.toolchain,
				host,
				workspace,
				tempDirectory,
				environment,
				turboEnvironment: context.turboEnvironment,
				...(store.store === undefined ? {} : { store: store.store }),
				secrets,
				timeoutSeconds,
			});
			install = installed.step;
			toolchain = installed.toolchain;
			exclusionsAdded = installed.exclusionsAdded;
			if (install.conclusion === "success") {
				yield* keepUpdateStore(store, toolchain.manager, { workspace, host });
			}
		}
		steps.push(install);
		/** Whether what is installed is what the manifests now say. */
		const installed = install.conclusion === "success";
		const quiet = changed?.length === 0;

		// Renovate, which needs the new install or, where nothing moved, none.
		let renovation: UpdateReport["renovation"];
		if (changed !== undefined && (installed || quiet) && !timedOut()) {
			const renovated = yield* runRenovate({
				root: workspace,
				repository: operation.repository,
				// A Biome that was held stays where the repository has it.
				biome: resolution?.heldDependencies.has(BIOME) ? undefined : operation.versions.biome,
				env: environment,
				platform: host.platform,
				secrets,
				timeoutSeconds,
			}).pipe(Effect.provide(workspaces(toolchain), { local: true }));
			steps.push(renovated.step);
			renovation = renovated.renovation;
		} else {
			steps.push(skippedStep({ step: "renovate" }));
		}

		// Changesets, tried after a failed install too: the manifests moved all the same.
		if (changed !== undefined && !quiet && !timedOut()) {
			steps.push(
				yield* runChangesets({ root: workspace, from: context.commit, secrets, timeoutSeconds }).pipe(
					Effect.provide(changesetsLayer(workspace, { command: pnpmCommand(toolchain), env: replay }), {
						local: true,
					}),
				),
			);
		} else {
			steps.push(skippedStep({ step: "changesets" }));
		}

		const leftOut = new Set<string>();
		const collect = Effect.result(
			collectChangesLeaving(
				{ workspace, commit: context.commit, tempDirectory, environment, os: context.os },
				underGithub,
			).pipe(
				Effect.tap((found) =>
					Effect.sync(() => {
						for (const path of found.leftOut) leftOut.add(path);
					}),
				),
			),
		);

		const scripts = operation.after ?? [];
		const runScripts = installed && !timedOut() && scripts.length > 0;
		// What differs before the scripts, in case what they leave cannot be collected.
		const before = runScripts ? yield* collect : undefined;
		// The scripts format with the Biome the repository now states, not the one setup detected.
		if (runScripts) {
			const refreshed = yield* refreshBiome({
				current: toolchain,
				workspace,
				host,
				environment,
				tempDirectory,
				timeoutSeconds,
			});
			toolchain = refreshed.toolchain;
			if (refreshed.note !== undefined) notes.push(reportText(refreshed.note, MAX_NOTE_LENGTH));
		}
		for (const script of scripts) {
			if (!runScripts || timedOut()) {
				steps.push(skippedStep({ step: "after", script }));
				continue;
			}
			steps.push(
				yield* runAfter({
					script,
					root: workspace,
					toolchain,
					platform: host.platform,
					tempDirectory,
					environment,
					variables: context.setupEnvironment,
					...(store.store === undefined ? {} : { store: store.store }),
					secrets,
					timeoutSeconds,
				}),
			);
		}

		// Read once, after the last that may write: the scripts may change the lockfile or the rules. Where nothing moved
		// no script runs, and renovate and changesets write no file a reading reads, so the repository is as it was.
		// After a failed or skipped install it is not known.
		let peersAfter = quiet ? peersBefore : Option.none();
		if (installed && Option.isSome(peersBefore)) peersAfter = yield* peersNow("after", toolchain);

		// Collect.
		let uploadsBeforeScripts = false;
		let changes: ChangesDocument | undefined;
		const collecting = makeStepOutput(secrets);
		steps.push(
			yield* updateStep(
				{ step: "collect", output: collecting },
				Effect.gen(function* () {
					const after = yield* collect;
					if (Result.isSuccess(after)) {
						changes = after.success.document;
						return { conclusion: "success" as const };
					}
					if (before === undefined || Result.isFailure(before)) return yield* Effect.fail(after.failure);
					changes = before.success.document;
					uploadsBeforeScripts = true;
					const ran = steps.reduce(
						(last, step, index) => (step.step === "after" && step.conclusion !== "skipped" ? index : last),
						-1,
					);
					const script = steps[ran];
					yield* Effect.logError(after.failure.message);
					if (script !== undefined) {
						steps[ran] = failedWith(script, after.failure.message, secrets);
					}
					return { conclusion: "success" as const };
				}),
			),
		);

		// The second reading is of the tree with what the scripts did, which is not what is uploaded then.
		const peers = comparePeers(peersBefore, uploadsBeforeScripts ? Option.none() : peersAfter);
		yield* Effect.logInfo(formatUpdatePeers(peers));

		for (const step of steps) yield* Effect.logInfo(formatUpdateStepLine(step));
		const named = namedLeftOut([...leftOut].sort());
		const omitted = resolution?.omitted;
		const lost = {
			moves: omitted?.moves ?? 0,
			held: omitted?.held ?? 0,
			...(peers.omitted === 0 ? {} : { peers: peers.omitted }),
		};
		const report = new UpdateReport({
			moves,
			held: heldBack,
			steps,
			peers: { checked: peers.checked, added: peers.added },
			...(lost.moves + lost.held + peers.omitted === 0 ? {} : { omitted: lost }),
			...(notes.length === 0 ? {} : { notes }),
			...(renovation === undefined ? {} : { renovation }),
			...(exclusionsAdded === undefined ? {} : { exclusionsAdded }),
			...(named.length === 0 ? {} : { leftOut: named }),
		});
		return { report, changes };
	}).pipe(
		Effect.timed,
		Effect.map(([duration, { report, changes }]) => ({
			result: new OperationResult({
				id: operation.id,
				conclusion: conclusionOf(report.steps),
				durationMs: Math.round(Duration.toMillis(duration)),
				update: report,
			}),
			...(changes === undefined ? {} : { changes }),
		})),
	);
