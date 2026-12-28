/**
 * One full run of the real `makeProgram` over test layers, shared by the suites that drive the whole program.
 *
 * Helper code only, never a test.
 */

import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
	Action,
	ActionEnvironment,
	ActionInput,
	ActionLogger,
	Artifact,
	Checkout,
	CheckoutResult,
	OidcTokenIssuer,
	PackageManagerInstaller,
	ToolInstaller,
} from "@effected/github-actions";
import { NpmRegistry } from "@effected/npm";
import type { Plan, PlanEvent } from "@savvy-web/sdk/plan";
import type { Stdio } from "effect";
import { Effect, FileSystem, Layer } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcess } from "effect/process";
import type { PlanSourceError } from "../../src/bot/plan-source.js";
import { PlanSource } from "../../src/bot/plan-source.js";
import { Reporter } from "../../src/bot/reporter.js";
import { makeProgram } from "../../src/program.js";
import { BuildCache } from "../../src/setup/build-cache.js";
import { DependencyCache } from "../../src/setup/dependency-cache.js";
import { runnerInputs } from "./action-manifest.js";
import type { ActionOutputsRecording, ActionStateRecording, LogLine } from "./doubles.js";
import {
	actionOutputsTestLayer,
	actionStateTestLayer,
	captureLogger,
	planSourceLayer,
	reporterRecordingLayer,
} from "./doubles.js";
import { checksumClient } from "./runtimes.js";
import { recording as recordingSpawner } from "./spawner.js";

/** The commit the checkout double lands on. */
export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const REF = "refs/pull/128/head";

/** What the kit answers when the checkout lands on the plan's commit. */
export const landed = new CheckoutResult({ ref: REF, commit: SHA, path: ".", repository: { owner: "o", name: "r" } });

/** Inputs for a run whose plan comes from the `PlanSource` double: any inline plan will do. */
export const INLINE = { plan: "{}" } as const;

/** Inputs for a plan the bot dispatched: `plan-id` and the bot's `api-url`. */
export const DISPATCHED = { "plan-id": "p-1", "api-url": "https://bot.example.test/v1/silk" } as const;

export interface Arrangement {
	/** What the workflow supplied; runner-shaped on top of the manifest defaults. */
	readonly supplied?: Record<string, string>;
	/** Extra variables in the runner's environment (`RUNNER_OS`, ...). */
	readonly runner?: Record<string, string>;
	/** Run at the `Debug` minimum level, as `Action.run` does under `RUNNER_DEBUG=1`. */
	readonly stepDebug?: boolean;
	/** What the plan source answers with. */
	readonly plan: Plan | PlanSourceError;
	readonly checkout?: ReturnType<typeof Checkout.recording>;
	/** The tool installer; the kit's double, which dies on any call, unless a test stages a runtime. */
	readonly installer?: Layer.Layer<ToolInstaller>;
	/** The package manager installer; the kit's double, which dies on any call, unless a test stages a manager. */
	readonly managerInstaller?: Layer.Layer<PackageManagerInstaller>;
	/** The dependency cache; the double that dies on any call, unless a test answers for it. */
	readonly dependencyCache?: Layer.Layer<DependencyCache>;
	/** The cache of a built tool; the double that dies on any call, unless a test answers for it. */
	readonly buildCache?: Layer.Layer<BuildCache>;
	/** The HTTP client the runtimes' checksum files are asked through; answers nothing, so a request dies, unless a test answers. */
	readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
	/** Called inside the plan source's `resolve`, with the outputs recorded up to that moment. */
	readonly onResolve?: (outputs: ActionOutputsRecording) => void;
	/** Called as a value is registered as a log mask. */
	readonly onSecret?: (value: string) => void;
	/** The artifact upload; the kit's double, which dies on any call, unless a test answers for it. */
	readonly artifact?: Layer.Layer<Artifact>;
	/** The workspace, when a test made it (a repository to collect changes from). */
	readonly workspace?: string;
	/** The npm registry reads; the kit's double, which dies on any call, unless a test answers. */
	readonly registry?: Layer.Layer<NpmRegistry>;
	/** Mints identity tokens; the kit's double, which dies on any call, unless a test answers. */
	readonly issuer?: Layer.Layer<OidcTokenIssuer>;
	/** Takes every command the run spawns, as it is spawned. */
	readonly commands?: Array<ChildProcess.Command>;
	/** Takes every log line as it is written, for a test that looks before the run ends. */
	readonly lines?: Array<LogLine>;
	/** Where the commands' piped output goes; the process's own streams unless a test takes them. */
	readonly stdio?: Layer.Layer<Stdio.Stdio>;
}

/**
 * One full run of the real `makeProgram` over test layers, in real temp
 * directories and with real `bash`, capturing the log stream, every published
 * output, every event and every group the logger opened.
 *
 * @remarks
 * Inputs arrive RUNNER-SHAPED: every input `action.yml` declares is present,
 * carrying the workflow-supplied value or its manifest default (or `""`).
 */
export const runProgram = (arrangement: Arrangement) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-" });
			yield* fs.makeDirectory(`${root}/workspace`);
			yield* fs.makeDirectory(`${root}/temp`);
			const workspace = arrangement.workspace ?? `${root}/workspace`;
			const outputs: ActionOutputsRecording = {
				sets: [],
				summaries: [],
				...(arrangement.onSecret === undefined ? {} : { onSecret: arrangement.onSecret }),
			};
			const state: ActionStateRecording = { entries: new Map() };
			const lines: Array<LogLine> = arrangement.lines ?? [];
			const events: Array<PlanEvent> = [];
			const groups: Array<string> = [];
			const phases: Array<string> = [];
			const checkout = arrangement.checkout ?? Checkout.recording(landed);
			const logger = ActionLogger.layerTest({
				group: (name, effect) => Effect.sync(() => groups.push(name)).pipe(Effect.andThen(effect)),
				phase: (title, effect) => Effect.sync(() => phases.push(title)).pipe(Effect.andThen(effect)),
			});
			// The plan source, wrapped so a test can look at the outputs the moment
			// the plan phase starts.
			const observed = (inner: Layer.Layer<PlanSource>): Layer.Layer<PlanSource> =>
				Layer.effect(
					PlanSource,
					Effect.gen(function* () {
						const source = yield* PlanSource;
						return {
							resolve: Effect.sync(() => arrangement.onResolve?.(outputs)).pipe(Effect.andThen(source.resolve)),
						};
					}),
				).pipe(Layer.provide(inner));
			// The reporter, wrapped so each `run-finished` takes a snapshot of every
			// output written up to the moment the bot is told.
			const atRunFinished: Array<ActionOutputsRecording["sets"]> = [];
			const reported = (inner: Layer.Layer<Reporter>): Layer.Layer<Reporter> =>
				Layer.effect(
					Reporter,
					Effect.gen(function* () {
						const reporter = yield* Reporter;
						return {
							emit: (event) =>
								Effect.sync(() => {
									if (event.type === "run-finished") {
										atRunFinished.push([...outputs.sets]);
									}
								}).pipe(Effect.andThen(reporter.emit(event))),
						};
					}),
				).pipe(Layer.provide(inner));
			const program = makeProgram(
				(): Layer.Layer<
					| PlanSource
					| Reporter
					| Checkout
					| ToolInstaller
					| PackageManagerInstaller
					| DependencyCache
					| BuildCache
					| Artifact
					| NpmRegistry
					| OidcTokenIssuer
				> =>
					Layer.mergeAll(
						observed(planSourceLayer(arrangement.plan)),
						reported(reporterRecordingLayer(events)),
						checkout.layer,
						arrangement.installer ?? ToolInstaller.layerTest(),
						arrangement.managerInstaller ?? PackageManagerInstaller.layerTest(),
						arrangement.dependencyCache ?? DependencyCache.layerTest(),
						arrangement.buildCache ?? BuildCache.layerTest(),
						arrangement.artifact ?? Artifact.layerTest(),
						arrangement.registry ?? NpmRegistry.layerTest(),
						arrangement.issuer ?? OidcTokenIssuer.layerTest(),
					),
			);
			const exit = yield* Effect.exit(
				recordingSpawner(program, arrangement.commands ?? []).pipe(
					Effect.provide(
						Layer.mergeAll(
							ActionInput.layer(runnerInputs(arrangement.supplied ?? INLINE)),
							ActionEnvironment.layerTest({
								GITHUB_WORKSPACE: workspace,
								GITHUB_RUN_ATTEMPT: "2",
								RUNNER_TEMP: `${root}/temp`,
								PATH: process.env.PATH ?? "/usr/bin:/bin",
								...arrangement.runner,
							}),
							logger,
							actionOutputsTestLayer(outputs),
							actionStateTestLayer(state),
							arrangement.httpClient ?? checksumClient().layer,
							captureLogger(lines),
							arrangement.stepDebug === true ? Action.layerStepDebug : Layer.empty,
							NodeServices.layer,
							NodeCrypto.layerDigest,
							arrangement.stdio ?? Layer.empty,
						),
					),
				),
			);
			return { exit, outputs, state, lines, events, groups, phases, checkout, root, atRunFinished };
		}),
	).pipe(Effect.provide(NodeServices.layer));
