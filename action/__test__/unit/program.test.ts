import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { inspect } from "node:util";
import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { Sha256Hex } from "@effected/crypto";
import type { ExtractOptions } from "@effected/github-actions";
import {
	Action,
	ActionEnvironment,
	ActionEnvironmentError,
	ActionInput,
	ActionLogger,
	Artifact,
	Checkout,
	CheckoutAuthError,
	CheckoutRefNotFoundError,
	CheckoutResult,
	OidcTokenError,
	OidcTokenIssuer,
	PackageManagerInstaller,
	PackageManagerInstallerError,
	ToolInstaller,
	ToolInstallerError,
} from "@effected/github-actions";
import { NpmRegistry, PublishedVersion } from "@effected/npm";
import { RuntimeDistribution } from "@effected/runtimes/distribution";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Redacted, Result, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { ChildProcess } from "effect/process";
import { ArtifactStepError } from "../../src/artifacts/changes.js";
import { PlanSource, PlanSourceError } from "../../src/bot/plan-source.js";
import { Reporter } from "../../src/bot/reporter.js";
import type { PlanEvent } from "../../src/contract/event.js";
import { ChangesIdentity, PlanIdentity } from "../../src/contract/identity.js";
import {
	ChangesSource,
	PackagesSource,
	Plan,
	PlanArtifact,
	PlanCheckout,
	PlanPublish,
	RunOperation,
} from "../../src/contract/plan.js";
import { RunResult, emptyResult } from "../../src/contract/result.js";
import {
	PlanCache,
	PlanSetup,
	PlanTurboCache,
	SetupBats,
	SetupBiomeVersion,
	SetupBuild,
	SetupInstall,
	SetupPackageManager,
	SetupRuntime,
} from "../../src/contract/setup.js";
import { PackFailedError, PublishFailedError, RunFailedError, makeProgram } from "../../src/program.js";
import { BuildCache } from "../../src/setup/build-cache.js";
import { DependencyCache, DependencyCacheState } from "../../src/setup/dependency-cache.js";
import { STATE_KEYS } from "../../src/state.js";
import { CheckoutStepError } from "../../src/steps/checkout.js";
import { UnsupportedRunnerError } from "../../src/steps/operations.js";
import { SetupStepError } from "../../src/steps/setup.js";
import { runnerInputs } from "../utils/action-manifest.js";
import { leakyUploadError, recordingArtifact } from "../utils/artifact.js";
import { status } from "../utils/bot.js";
import type { ActionOutputsRecording, ActionStateRecording, LogLine } from "../utils/doubles.js";
import {
	actionOutputsTestLayer,
	actionStateTestLayer,
	captureLogger,
	planSourceLayer,
	reporterRecordingLayer,
} from "../utils/doubles.js";
import type { InstallCall } from "../utils/package-manager.js";
import {
	managerVersionScript,
	managerWithInstallScript,
	recordingManagerInstaller,
	stageManager,
} from "../utils/package-manager.js";
import type { BuiltPackage } from "../utils/packing.js";
import { NPM, stageNpm, writeBuild } from "../utils/packing.js";
import { makeRepository } from "../utils/repository.js";
import type { ProvisionCall, ProvisionFileCall } from "../utils/runtimes.js";
import {
	batsVersionScript,
	biomeVersionScript,
	checksumClient,
	checksumFileFor,
	liveBuild,
	recordingInstaller,
	stageBats,
	stageBinary,
	stageRuntime,
	versionScript,
} from "../utils/runtimes.js";
import { recording as recordingSpawner } from "../utils/spawner.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
/** The digest a plan's runtime gives, so that no run here asks the publisher for one. */
const DIGEST = Sha256Hex.make("d".repeat(64));
const REF = "refs/pull/128/head";

const op = (id: string, command: string, extra: { readonly timeoutSeconds?: number } = {}): RunOperation =>
	new RunOperation({ kind: "run", id, name: `Name of ${id}`, command, ...extra });

const planOf = (
	operations: ReadonlyArray<RunOperation>,
	extra: {
		readonly checkout?: PlanCheckout;
		readonly failFast?: boolean;
		readonly setup?: PlanSetup;
		readonly cache?: PlanCache;
	} = {},
): Plan => new Plan({ $schema: PlanIdentity.$id, id: "pln_1", operations, ...extra });

const withCheckout = { checkout: new PlanCheckout({ ref: REF, sha: SHA }) };

const withSetup = {
	setup: new PlanSetup({ runtimes: [new SetupRuntime({ name: "node", version: "22.11.0", sha256: DIGEST })] }),
};

/** A tool installer whose every install fails the way a download that cannot be fetched does. */
const failingInstaller = recordingInstaller(
	[],
	() => new ToolInstallerError({ reason: "downloadFailed", subject: "node" }),
);

/** What the kit answers when the checkout lands on the plan's commit. */
const landed = new CheckoutResult({ ref: REF, commit: SHA, path: ".", repository: { owner: "o", name: "r" } });

/** Inputs for a run whose plan comes from the `PlanSource` double: any inline plan will do. */
const INLINE = { plan: "{}" } as const;

/** Inputs for a plan the bot dispatched: `plan-id` and the bot's `api-url`. */
const DISPATCHED = { "plan-id": "p-1", "api-url": "https://bot.example.test/v1/silk" } as const;

interface Arrangement {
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
const runProgram = (arrangement: Arrangement) =>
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
						),
					),
				),
			);
			return { exit, outputs, state, lines, events, groups, phases, checkout, root, atRunFinished };
		}),
	).pipe(Effect.provide(NodeServices.layer));

const names = (recording: ActionOutputsRecording): ReadonlyArray<string> => recording.sets.map((entry) => entry.name);

/** The decoded `result` payload from a recorded `setJson` write. */
const resultPayload = (recording: ActionOutputsRecording, index = -1) => {
	const write = recording.sets.filter((entry) => entry.name === "result").at(index);
	assert.isDefined(write, "no `result` output was published");
	return JSON.parse(write.value) as {
		readonly planId: string;
		readonly conclusion: string;
		readonly phases: ReadonlyArray<{ readonly name: string; readonly conclusion: string; readonly durationMs: number }>;
		readonly checkout?: { readonly ref: string; readonly sha: string };
		readonly turboCache?: boolean;
		readonly artifacts?: ReadonlyArray<{ name: string; id: number; digest: string; size: number }>;
		readonly setup?: {
			readonly runtimes: ReadonlyArray<{ readonly name: string; readonly version: string; readonly verified: boolean }>;
			readonly packageManager?: { readonly name: string; readonly version: string; readonly verified: boolean };
			readonly install?: { readonly mode: string; readonly ignoreScripts: boolean; readonly cache: string };
			readonly tools?: ReadonlyArray<{ readonly kind: string; readonly version: string; readonly source?: string }>;
		};
		readonly operations: ReadonlyArray<{ readonly id: string; readonly conclusion: string }>;
		readonly packages?: ReadonlyArray<Record<string, string>>;
	};
};

const conclusionOutput = (recording: ActionOutputsRecording): string | undefined =>
	recording.sets.filter((entry) => entry.name === "conclusion").at(-1)?.value;

const phaseSummary = (recording: ActionOutputsRecording) =>
	resultPayload(recording).phases.map((phase) => `${phase.name}:${phase.conclusion}`);

/** The error of a failed exit; fails the test when the exit is a success or a defect. */
const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
	assert.isTrue(Exit.isFailure(exit), "expected the program to fail");
	if (!Exit.isFailure(exit)) return undefined;
	const failure = Cause.findErrorOption(exit.cause);
	assert.isTrue(Option.isSome(failure), `expected a typed failure, got ${Cause.pretty(exit.cause)}`);
	return Option.getOrUndefined(failure);
};

/** Asserts that `secret` is in no log line, output, job summary, event or failure of a run. */
const assertNowhere = (
	secret: string,
	run: {
		readonly lines: ReadonlyArray<LogLine>;
		readonly outputs: ActionOutputsRecording;
		readonly events: ReadonlyArray<PlanEvent>;
		readonly exit: Exit.Exit<unknown, unknown>;
	},
): void => {
	for (const line of run.lines) assert.notInclude(line.message, secret, `a ${line.level} line carries the secret`);
	assert.notInclude(JSON.stringify(run.outputs.sets), secret);
	assert.notInclude(JSON.stringify(run.outputs.summaries), secret);
	assert.notInclude(JSON.stringify(run.events), secret);
	assert.notInclude(Exit.isFailure(run.exit) ? Cause.pretty(run.exit.cause) : "", secret);
};

const isDebugInputs = (line: LogLine) => line.level === "Debug" && line.message.startsWith("Decoded inputs:");

/**
 * A run whose setup installs `node` from a runtime staged on disk (a script
 * that prints `v22.11.0`), with the temp files a command can write to for the
 * test to read back.
 */
const runStaged = (
	build: (paths: { readonly pathFile: string; readonly versionFile: string }) => Plan,
	script = versionScript("node", "22.11.0"),
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const staged = yield* stageRuntime("node", script);
			const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
			const paths = { pathFile: `${out}/path`, versionFile: `${out}/version` };
			const calls: Array<ProvisionCall> = [];
			const run = yield* runProgram({
				plan: build(paths),
				installer: recordingInstaller(calls, () => staged),
			});
			const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
			return { ...run, staged, calls, path: yield* read(paths.pathFile), version: yield* read(paths.versionFile) };
		}),
	).pipe(Effect.provide(NodeServices.layer));

/** The kit's failure for a download that does not match the plan's integrity. */
const failingManager = new PackageManagerInstallerError({
	reason: "integrityMismatch",
	artifact: "package",
	name: "pnpm",
	version: "12.10.1",
});

const SETUP_NODE = new PlanSetup({
	runtimes: [new SetupRuntime({ name: "node", version: "22.11.0", sha256: DIGEST })],
});

/** The one operation of a staged run: records the `PATH` it ran with and what `node --version` says. */
const recordingPlan = (paths: { readonly pathFile: string; readonly versionFile: string }, extra = {}) =>
	planOf([op("a", `printf '%s' "$PATH" > '${paths.pathFile}' && node --version > '${paths.versionFile}'`)], {
		setup: SETUP_NODE,
		...extra,
	});

const TURBO = new PlanTurboCache({ api: "https://turbo.example.test", token: "distinctive-turbo-token-9c2e" });
/** A cache that is Turbo access and nothing else. */
const TURBO_ONLY = new PlanCache({ read: [], turbo: TURBO });

/** A command that writes the three Turbo variables it sees to `file`. */
const printTurbo = (file: string): string =>
	`printf '%s|%s|%s' "\${TURBO_API-unset}" "\${TURBO_TOKEN-unset}" "\${TURBO_TEAM-unset}" > '${file}'`;

const GIVEN = `${TURBO.api}|${TURBO.token}|silk`;

/** The `token` input of a run that looks for it. */
const JOB_TOKEN = "distinctive-job-token-4b7a";
/** Inputs for an inline plan with that token. */
const WITH_TOKEN = { ...INLINE, token: JOB_TOKEN } as const;

/** A command that writes the `GITHUB_TOKEN` it sees to `file`. */
const printToken = (file: string): string => `printf '%s' "\${GITHUB_TOKEN-unset}" > '${file}'`;

/** An operation, marked with `githubToken` or not. */
const tokenOp = (id: string, command: string, marked: boolean, cwd?: string): RunOperation =>
	new RunOperation({
		kind: "run",
		id,
		name: `Name of ${id}`,
		command,
		...(marked ? { githubToken: true as const } : {}),
		...(cwd === undefined ? {} : { cwd }),
	});

describe("program", () => {
	describe("Turbo access", () => {
		/** A run of one operation per entry, each recording the Turbo variables it saw. */
		const runRecording = (envs: ReadonlyArray<Record<string, string> | undefined>, cache?: PlanCache) =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
					const run = yield* runProgram({
						plan: planOf(
							envs.map(
								(env, at) =>
									new RunOperation({
										kind: "run",
										id: `o${at}`,
										name: `Name of o${at}`,
										command: printTurbo(`${out}/${at}`),
										...(env === undefined ? {} : { env }),
									}),
							),
							cache === undefined ? {} : { cache },
						),
					});
					const seen = yield* Effect.forEach(envs, (_, at) => fs.readFileString(`${out}/${at}`));
					return { ...run, seen };
				}),
			).pipe(Effect.provide(NodeServices.layer));

		it.live("masks the Turbo token before anything else runs", () =>
			Effect.gen(function* () {
				const checkout = Checkout.recording(landed);
				const commands: Array<ChildProcess.Command> = [];
				const lines: Array<LogLine> = [];
				const masked: Array<{ value: string; checkouts: number; commands: number; lines: number }> = [];
				const { exit } = yield* runProgram({
					plan: planOf([op("a", "true")], { ...withCheckout, cache: TURBO_ONLY }),
					checkout,
					commands,
					lines,
					onSecret: (value) => {
						masked.push({
							value,
							checkouts: checkout.checkouts().length,
							commands: commands.length,
							lines: lines.length,
						});
					},
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.deepStrictEqual(masked, [{ value: TURBO.token, checkouts: 0, commands: 0, lines: 0 }]);
				// The control: the run did log, check out and spawn afterwards.
				assert.isTrue(lines.some((line) => line.message.startsWith("Plan resolved")));
				assert.strictEqual(checkout.checkouts().length, 1);
				assert.strictEqual(commands.length, 1);
			}),
		);

		it.live("a plan with Turbo access and no setup gives every command the variables", () =>
			Effect.gen(function* () {
				const { exit, seen } = yield* runRecording([undefined, undefined], TURBO_ONLY);
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.deepStrictEqual(seen, [GIVEN, GIVEN]);
				const without = yield* runRecording([undefined]);
				assert.deepStrictEqual(without.seen, ["unset|unset|unset"]);
			}),
		);

		it.live("an operation's own env wins over Turbo's variables", () =>
			Effect.gen(function* () {
				const { seen } = yield* runRecording([{ TURBO_TEAM: "mine" }, undefined], TURBO_ONLY);
				assert.deepStrictEqual(seen, [`${TURBO.api}|${TURBO.token}|mine`, GIVEN]);
			}),
		);

		it.live("the token is in no log line, output, event or result", () =>
			Effect.gen(function* () {
				const inline = JSON.stringify({ cache: { read: [], turbo: { api: TURBO.api, token: TURBO.token } } });
				for (const supplied of [{ plan: inline }, DISPATCHED]) {
					for (const command of ["true", "exit 1"]) {
						const masked: Array<string> = [];
						const { lines, outputs, events, exit } = yield* runProgram({
							plan: planOf([op("a", command)], { cache: TURBO_ONLY }),
							supplied,
							stepDebug: true,
							onSecret: (value) => {
								masked.push(value);
							},
						});
						// The controls: the run had the token, logged at Debug and published a result and an event.
						assert.deepStrictEqual(masked, [TURBO.token]);
						assert.isTrue(lines.some(isDebugInputs));
						assert.isNotEmpty(outputs.sets);
						assert.isNotEmpty(outputs.summaries);
						assert.isNotEmpty(events);
						assertNowhere(TURBO.token, { lines, outputs, events, exit });
					}
				}
			}),
		);

		it.live("the result says whether access was given", () =>
			Effect.gen(function* () {
				const given = yield* runRecording([undefined], TURBO_ONLY);
				assert.strictEqual(resultPayload(given.outputs).turboCache, true);
				// The interim result after the plan says it too, and so does the event.
				assert.strictEqual(resultPayload(given.outputs, 1).turboCache, true);
				const finished = given.events.find((event) => event.type === "run-finished");
				assert.isTrue(finished?.type === "run-finished");
				if (finished?.type === "run-finished") assert.strictEqual(finished.result.turboCache, true);

				const none = yield* runRecording([undefined]);
				assert.strictEqual(resultPayload(none.outputs).turboCache, false);

				const unresolved = yield* runProgram({
					plan: new PlanSourceError({ reason: "malformed" }),
				});
				assert.notProperty(resultPayload(unresolved.outputs), "turboCache");
			}),
		);
	});

	describe("the job's token", () => {
		/** A run of one operation per entry of `marks`, each recording the `GITHUB_TOKEN` it saw. */
		const runRecording = (
			marks: ReadonlyArray<boolean>,
			arrangement: Pick<Arrangement, "supplied" | "runner" | "onSecret"> = { supplied: WITH_TOKEN },
		) =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
					const run = yield* runProgram({
						...arrangement,
						plan: planOf(marks.map((marked, at) => tokenOp(`o${at}`, printToken(`${out}/${at}`), marked))),
					});
					const seen = yield* Effect.forEach(marks, (_, at) => fs.readFileString(`${out}/${at}`));
					return { ...run, seen };
				}),
			).pipe(Effect.provide(NodeServices.layer));

		const warnings = (lines: ReadonlyArray<LogLine>) =>
			lines.filter((line) => line.level === "Warn").map((line) => line.message);

		it.live("only the marked operation gets the token input as GITHUB_TOKEN", () =>
			Effect.gen(function* () {
				const { exit, seen, lines } = yield* runRecording([false, true, false]);
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.deepStrictEqual(seen, ["unset", JOB_TOKEN, "unset"]);
				assert.deepStrictEqual(warnings(lines), []);
			}),
		);

		it.live("with a GITHUB_TOKEN in the job's environment, a marked operation gets the input's instead", () =>
			Effect.gen(function* () {
				const { seen } = yield* runRecording([false, true], {
					supplied: WITH_TOKEN,
					runner: { GITHUB_TOKEN: "the-jobs-own" },
				});
				assert.deepStrictEqual(seen, ["the-jobs-own", JOB_TOKEN]);
			}),
		);

		it.live("an empty token input warns once, naming the operation, which still runs without it", () =>
			Effect.gen(function* () {
				const masked: Array<string> = [];
				const onSecret = (value: string) => {
					masked.push(value);
				};
				const { exit, seen, lines } = yield* runRecording([false, true], {
					supplied: { ...INLINE, token: "" },
					onSecret,
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.deepStrictEqual(seen, ["unset", "unset"]);
				assert.deepStrictEqual(warnings(lines), [
					"Operation o1 asks for the job's token, but the `token` input is empty: GITHUB_TOKEN is not set by the action.",
				]);
				// The job's own stays, marked or not.
				const inherited = yield* runRecording([true], {
					supplied: { ...INLINE, token: "" },
					runner: { GITHUB_TOKEN: "the-jobs-own" },
					onSecret,
				});
				assert.deepStrictEqual(inherited.seen, ["the-jobs-own"]);
				assert.deepStrictEqual(masked, []);
			}),
		);

		it.live("masks the token in the plan phase, before anything else runs, only when an operation is marked", () =>
			Effect.gen(function* () {
				const checkout = Checkout.recording(landed);
				const commands: Array<ChildProcess.Command> = [];
				const lines: Array<LogLine> = [];
				const masked: Array<{ value: string; checkouts: number; commands: number; lines: number }> = [];
				const onSecret = (value: string) => {
					masked.push({
						value,
						checkouts: checkout.checkouts().length,
						commands: commands.length,
						lines: lines.length,
					});
				};
				const { exit } = yield* runProgram({
					supplied: WITH_TOKEN,
					plan: planOf([tokenOp("a", "true", false), tokenOp("b", "true", true)], withCheckout),
					checkout,
					commands,
					lines,
					onSecret,
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.deepStrictEqual(masked, [{ value: JOB_TOKEN, checkouts: 0, commands: 0, lines: 0 }]);
				// The control: the run did log, check out and spawn afterwards.
				assert.isNotEmpty(lines);
				assert.strictEqual(checkout.checkouts().length, 1);
				assert.strictEqual(commands.length, 2);

				masked.length = 0;
				yield* runProgram({ supplied: WITH_TOKEN, plan: planOf([tokenOp("a", "true", false)]), onSecret });
				assert.deepStrictEqual(masked, []);
			}),
		);

		it.live("the token is in no log line, output, event or result, at Debug too", () =>
			Effect.gen(function* () {
				// A command that succeeds, one that fails, and one that cannot start.
				// The first is the control that the command was given a token: without one it would not succeed.
				const cases = [
					[tokenOp("a", 'test -n "$GITHUB_TOKEN"', true), "success"],
					[tokenOp("a", "exit 1", true), "failure"],
					[tokenOp("a", "true", true, "no-such-directory"), "failure"],
				] as const;
				for (const [operation, conclusion] of cases) {
					for (const supplied of [WITH_TOKEN, { ...DISPATCHED, token: JOB_TOKEN }]) {
						const masked: Array<string> = [];
						const { lines, outputs, events, exit } = yield* runProgram({
							plan: planOf([operation]),
							supplied,
							stepDebug: true,
							onSecret: (value) => {
								masked.push(value);
							},
						});
						// The controls: the run had the token, logged at Debug and published a result and an event.
						assert.deepStrictEqual(masked, [JOB_TOKEN]);
						assert.deepStrictEqual(
							resultPayload(outputs).operations.map((each) => each.conclusion),
							[conclusion],
						);
						assert.isTrue(lines.some(isDebugInputs));
						assert.isNotEmpty(outputs.sets);
						assert.isNotEmpty(outputs.summaries);
						assert.isNotEmpty(events);
						assertNowhere(JOB_TOKEN, { lines, outputs, events, exit });
					}
				}
			}),
		);
	});

	it.live("writes the baseline before any work, then the final result", () =>
		Effect.gen(function* () {
			const { exit, outputs } = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.isTrue(Exit.isSuccess(exit));
			// The ordering IS the contract. Six writes: the baseline pair first, the
			// interim pair after the plan phase, then the final pair. A program that
			// emitted the baseline from `Effect.onError` would record only the final
			// pair here, and would OVERWRITE it on a later failure with a false
			// statement about work that actually happened.
			assert.deepStrictEqual(names(outputs), ["conclusion", "result", "conclusion", "result", "conclusion", "result"]);
			assert.strictEqual(outputs.sets[0]?.value, "failure");
			assert.deepStrictEqual(
				resultPayload(outputs, 0),
				JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(emptyResult))),
			);
			assert.strictEqual(conclusionOutput(outputs), "success");
		}),
	);

	it.live("publishes an interim result after each phase, and the final one last", () =>
		Effect.gen(function* () {
			const { exit, outputs, events, atRunFinished } = yield* runProgram({
				plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
			});
			assert.isTrue(Exit.isSuccess(exit));
			// The baseline, one after `plan`, one after `checkout`, and the final one.
			assert.deepStrictEqual(names(outputs), [
				"conclusion",
				"result",
				"conclusion",
				"result",
				"conclusion",
				"result",
				"conclusion",
				"result",
			]);
			const writes = [0, 1, 2, 3].map((index) => resultPayload(outputs, index));
			assert.deepStrictEqual(
				writes.map((payload) => payload.phases.map((phase) => phase.name)),
				[[], ["plan"], ["plan", "checkout"], ["plan", "checkout", "operations"]],
			);
			// Every write but the last decodes as a result and says failure: the run is not over.
			for (const payload of writes.slice(0, -1)) {
				assert.strictEqual(payload.conclusion, "failure");
				Schema.decodeUnknownSync(RunResult)(payload);
			}
			assert.deepStrictEqual(
				outputs.sets.filter((entry) => entry.name === "conclusion").map((entry) => entry.value),
				["failure", "failure", "failure", "success"],
			);
			assert.deepStrictEqual(writes[1]?.operations, []);
			assert.deepStrictEqual(writes[2]?.checkout, { ref: REF, sha: SHA });
			// The bot is told once, after the final write and not before.
			assert.strictEqual(atRunFinished.length, 1);
			assert.strictEqual(atRunFinished[0]?.length, 8);
			assert.strictEqual(events.filter((event) => event.type === "run-finished").length, 1);
		}),
	);

	it.live("the baseline is already published when the plan phase starts", () =>
		Effect.gen(function* () {
			const seen: Array<ReadonlyArray<string>> = [];
			const { exit } = yield* runProgram({
				plan: planOf([]),
				onResolve: (outputs) => {
					seen.push(names(outputs));
					assert.deepStrictEqual(
						resultPayload(outputs),
						JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(emptyResult))),
					);
				},
			});
			assert.isTrue(Exit.isSuccess(exit));
			// Exactly the baseline, nothing refined yet, and the plan phase did run.
			assert.deepStrictEqual(seen, [["conclusion", "result"]]);
		}),
	);

	describe("publishes the result before it reports", () => {
		// At the moment the bot is told, the outputs must already hold the final
		// result: with a bot that is down, `run-finished` can spend its whole
		// delivery budget retrying, and a cancel in that window must not leave the
		// baseline in place of a finished result.
		// `writes` is how many outputs each path writes, a `conclusion` and a `result` per publication: the baseline, an
		// interim result after the plan (and after the checkout when it landed), and the final one. A duplicated final
		// pair would pass a lower bound.
		const paths: ReadonlyArray<readonly [string, Arrangement, number]> = [
			["a successful run", { plan: planOf([op("a", "true")], withCheckout) }, 8],
			[
				"a checkout failure",
				{
					plan: planOf([op("a", "true")], withCheckout),
					checkout: Checkout.recording(new CheckoutRefNotFoundError({ ref: REF })),
				},
				6,
			],
			["a failed operation (RunFailedError)", { plan: planOf([op("a", "exit 1")]) }, 6],
			["an unsupported runner", { plan: planOf([op("a", "true")]), runner: { RUNNER_OS: "Windows" } }, 6],
		];
		for (const [name, arrangement, writes] of paths) {
			it.live(name, () =>
				Effect.gen(function* () {
					const { events, atRunFinished, outputs } = yield* runProgram(arrangement);
					assert.strictEqual(atRunFinished.length, 1, "run-finished must be emitted exactly once");
					const written = atRunFinished[0] ?? [];
					// Pairs of `conclusion` and `result`: the baseline first, any interim
					// results, and the final pair last, all already recorded.
					assert.strictEqual(written.length, writes);
					assert.deepStrictEqual(
						written.map((entry) => entry.name),
						written.map((_, index) => (index % 2 === 0 ? "conclusion" : "result")),
					);
					const finished = events.find((event) => event.type === "run-finished");
					assert.isDefined(finished);
					if (finished?.type === "run-finished") {
						const encoded = JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(finished.result)));
						assert.deepStrictEqual(JSON.parse(written.at(-1)?.value ?? "null"), encoded);
						assert.strictEqual(written.at(-2)?.value, finished.result.conclusion);
					}
					// Nothing was written after the report: the snapshot is the whole log.
					assert.strictEqual(written.length, outputs.sets.length);
				}),
			);
		}
	});

	it.live("a run that aborts in readInputs still has the baseline, and only that", () =>
		Effect.gen(function* () {
			// Neither `plan-id` nor `plan`: the earliest thing that can abort the run.
			const { exit, outputs, events } = yield* runProgram({ supplied: {}, plan: planOf([]) });
			const error = failureOf(exit);
			assert.strictEqual((error as { readonly _tag?: string })._tag, "InputError");
			assert.deepStrictEqual(names(outputs), ["conclusion", "result"]);
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(resultPayload(outputs).phases, []);
			assert.deepStrictEqual(events, []);
		}),
	);

	it.live("a successful plan: phases plan, checkout, operations all success; conclusion success", () =>
		Effect.gen(function* () {
			const { exit, outputs, events, state, checkout } = yield* runProgram({
				plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
			});
			assert.isTrue(Exit.isSuccess(exit));
			const payload = resultPayload(outputs);
			assert.strictEqual(payload.conclusion, "success");
			assert.strictEqual(payload.planId, "pln_1");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:success", "operations:success"]);
			assert.deepStrictEqual(payload.checkout, { ref: REF, sha: SHA });
			assert.deepStrictEqual(
				payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
				["a:success", "b:success"],
			);
			// The events end with run-finished carrying the same result that was
			// written to the output.
			const last = events.at(-1);
			assert.strictEqual(last?.type, "run-finished");
			if (last?.type === "run-finished") {
				assert.deepStrictEqual(JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(last.result))), payload);
			}
			assert.deepStrictEqual(
				events.map((event) => event.type),
				["operation-started", "operation-finished", "operation-started", "operation-finished", "run-finished"],
			);
			// The checkout was asked for the plan's commit, once.
			assert.strictEqual(checkout.checkouts().length, 1);
			// Cross-phase state was saved under the declared key.
			assert.isTrue(state.entries.has("startTime"));
		}),
	);

	it.live("phase durations come from the clock", () =>
		Effect.gen(function* () {
			const { outputs } = yield* runProgram({ plan: planOf([op("a", "sleep 0.2")], withCheckout) });
			const operations = resultPayload(outputs).phases.find((phase) => phase.name === "operations");
			assert.isAtLeast(operations?.durationMs ?? 0, 150);
		}),
	);

	it.live("writes the run summary and one run-finished through the report step", () =>
		Effect.gen(function* () {
			const { outputs, events } = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.strictEqual(outputs.summaries.length, 1);
			assert.include(outputs.summaries[0] ?? "", "## Silk: success");
			assert.strictEqual(events.filter((event) => event.type === "run-finished").length, 1);
		}),
	);

	it.live("a plan with no checkout logs the SKIPPED line and never calls Checkout", () =>
		Effect.gen(function* () {
			const { exit, lines, checkout, outputs } = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.isTrue(Exit.isSuccess(exit));
			assert.isTrue(
				lines.some((line) => line.message === "Step: Checkout — SKIPPED: the plan has no checkout section"),
			);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:success"]);
			assert.isUndefined(resultPayload(outputs).checkout);
		}),
	);

	it.live("plan and checkout open groups; the operations are a phase heading, never a group", () =>
		Effect.gen(function* () {
			const { groups, phases } = yield* runProgram({ plan: planOf([op("a", "true")], withCheckout) });
			// A group cannot nest in the runner's log: each operation opens its own,
			// so the phase around them is a heading.
			assert.deepStrictEqual(groups, ["Plan", "Checkout", "Name of a"]);
			assert.deepStrictEqual(phases, ["Operations"]);
		}),
	);

	it.live("names the decisions in the log: the plan resolved, what was checked out", () =>
		Effect.gen(function* () {
			const { lines } = yield* runProgram({ plan: planOf([op("a", "true")], withCheckout) });
			assert.isTrue(lines.some((line) => line.message === "Plan resolved: pln_1 (1 operation)"));
			assert.isTrue(lines.some((line) => line.message === `Checked out ${REF} at ${SHA}`));
		}),
	);

	it.live("commands run with the action's inputs and credentials removed", () =>
		Effect.gen(function* () {
			// The environment carries the action's own input and the OIDC request
			// credential, and one ordinary variable. The first command asserts the
			// first two are not merely empty but absent; the second is the control
			// proving the ordinary variable is still there, so the first cannot pass
			// by running in an empty environment.
			const { exit, outputs } = yield* runProgram({
				runner: {
					INPUT_PLAN: "{}",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
					KEEP_ME: "kept",
				},
				plan: planOf([
					op("absent", `test -z "$(env | grep -E '^(INPUT_PLAN|ACTIONS_ID_TOKEN_REQUEST_TOKEN)=')"`),
					op("control", `test "$KEEP_ME" = kept`),
				]),
			});
			assert.isTrue(Exit.isSuccess(exit), String(exit));
			assert.deepStrictEqual(
				resultPayload(outputs).operations.map((entry) => entry.conclusion),
				["success", "success"],
			);
		}),
	);

	it.live("a failing operation fails the job with RunFailedError naming it", () =>
		Effect.gen(function* () {
			const { exit, outputs, events } = yield* runProgram({
				plan: planOf([op("a", "true"), op("b", "exit 2"), op("c", "true")]),
			});
			const error = failureOf(exit);
			assert.instanceOf(error, RunFailedError);
			if (error instanceof RunFailedError) {
				assert.deepStrictEqual(error.failed, ["b"]);
				assert.strictEqual(error.message, "Operations failed: b");
			}
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			// The later operation still ran, and the bot was told how it all ended.
			assert.strictEqual(resultPayload(outputs).operations.at(-1)?.conclusion, "success");
			assert.strictEqual(events.at(-1)?.type, "run-finished");
		}),
	);

	it.live(
		"a dispatched plan whose operation fails ends the job without failing it: the verdict is the bot's, in the result and the event",
		() =>
			Effect.gen(function* () {
				const { exit, outputs, events, lines } = yield* runProgram({
					supplied: DISPATCHED,
					plan: planOf([op("a", "true"), op("b", "exit 2"), op("c", "true")]),
				});
				assert.isTrue(Exit.isSuccess(exit), String(exit));
				// The verdict is unchanged: the outputs and the bot say the run failed, and which operation.
				assert.strictEqual(conclusionOutput(outputs), "failure");
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
				const finished = events.at(-1);
				assert.strictEqual(finished?.type, "run-finished");
				// The log says why the job did not fail, naming the operations, once.
				const said = lines.filter((line) => line.message.startsWith("Operations failed: b."));
				assert.strictEqual(said.length, 1, lines.map((line) => line.message).join("\n"));
				assert.strictEqual(said[0]?.level, "Info");
			}),
	);

	it.live("a dispatched plan still fails the job when the run could not finish: a setup failure", () =>
		Effect.gen(function* () {
			const { exit, events } = yield* runProgram({
				supplied: DISPATCHED,
				installer: failingInstaller,
				plan: planOf([op("a", "true")], withSetup),
			});
			assert.isTrue(Exit.isFailure(exit), "a setup failure must fail the job");
			assert.strictEqual(events.at(-1)?.type, "run-finished");
		}),
	);

	it.live("RunFailedError lists failures and timeouts in plan order, never a skipped operation", () =>
		Effect.gen(function* () {
			const { exit } = yield* runProgram({
				plan: planOf([
					op("a", "exit 1"),
					op("b", "true"),
					op("c", "sleep 30", { timeoutSeconds: 1 }),
					op("d", "exit 3"),
				]),
			});
			const error = failureOf(exit);
			assert.instanceOf(error, RunFailedError);
			if (error instanceof RunFailedError) {
				assert.deepStrictEqual(error.failed, ["a", "c", "d"]);
				assert.strictEqual(error.message, "Operations failed: a, c, d");
			}
			const halted = yield* runProgram({ plan: planOf([op("a", "exit 1"), op("b", "true")], { failFast: true }) });
			const haltedError = failureOf(halted.exit);
			assert.instanceOf(haltedError, RunFailedError);
			if (haltedError instanceof RunFailedError) {
				assert.deepStrictEqual(haltedError.failed, ["a"]);
			}
			assert.strictEqual(resultPayload(halted.outputs).operations.at(-1)?.conclusion, "skipped");
		}),
	);

	it.live("a plan failure publishes the plan phase as failed, sends no events, and fails with PlanSourceError", () =>
		Effect.gen(function* () {
			const failure = new PlanSourceError({ reason: "not-found" });
			const { exit, outputs, events, checkout, lines } = yield* runProgram({ plan: failure });
			assert.strictEqual(failureOf(exit), failure);
			// The baseline, then the result that says the plan phase failed.
			assert.deepStrictEqual(names(outputs), ["conclusion", "result", "conclusion", "result"]);
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:failure"]);
			assert.deepStrictEqual(resultPayload(outputs).operations, []);
			assert.deepStrictEqual(events, []);
			// The job summary says why, in the error's own fixed words.
			assert.deepStrictEqual(outputs.summaries, [`## Silk: failure\n\n${failure.message}`]);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.isFalse(lines.some((line) => line.message.startsWith("Plan resolved")));
		}),
	);

	it.live(
		"a checkout failure reports every operation skipped, emits run-finished, and fails with CheckoutStepError",
		() =>
			Effect.gen(function* () {
				const recording = Checkout.recording(new CheckoutRefNotFoundError({ ref: REF }));
				const { exit, outputs, events } = yield* runProgram({
					plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
					checkout: recording,
				});
				const error = failureOf(exit);
				assert.instanceOf(error, CheckoutStepError);
				if (error instanceof CheckoutStepError) {
					assert.strictEqual(error.reason, "ref-not-found");
				}
				// The baseline, the interim after `plan`, and the final result.
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
				assert.strictEqual(conclusionOutput(outputs), "failure");
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:failure"]);
				const payload = resultPayload(outputs);
				assert.deepStrictEqual(
					payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
					["a:skipped", "b:skipped"],
				);
				assert.isUndefined(payload.checkout);
				// Only the report went out: no operation started.
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
				assert.strictEqual(outputs.summaries.length, 1);
			}),
	);

	// An empty token, and one that is only whitespace (a workflow expression that came out blank on
	// a line of its own), are the same absence.
	for (const [label, token] of [
		["empty", ""],
		["whitespace-only", "  \n  "],
	] as const) {
		it.live(`${label} token fails the checkout no-token and skips every operation`, () =>
			Effect.gen(function* () {
				const { exit, outputs, checkout } = yield* runProgram({
					supplied: { ...INLINE, token },
					plan: planOf([op("a", "true")], withCheckout),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, CheckoutStepError);
				if (error instanceof CheckoutStepError) {
					assert.strictEqual(error.reason, "no-token");
				}
				assert.strictEqual(checkout.checkouts().length, 0);
				assert.deepStrictEqual(
					resultPayload(outputs).operations.map((entry) => entry.conclusion),
					["skipped"],
				);
			}),
		);
	}

	it.live("a token with whitespace around it reaches the checkout trimmed", () =>
		Effect.gen(function* () {
			const { exit, checkout } = yield* runProgram({
				supplied: { ...INLINE, token: "  ghs_padded-token \n" },
				plan: planOf([op("a", "true")], withCheckout),
			});
			assert.strictEqual(exit._tag, "Success");
			const [call] = checkout.checkouts();
			assert.strictEqual(call?.auth._tag, "Token");
			if (call?.auth._tag === "Token") {
				assert.strictEqual(Redacted.value(call.auth.token), "ghs_padded-token");
			}
		}),
	);

	it.live("an unsupported runner fails the operations phase with every operation skipped", () =>
		Effect.gen(function* () {
			const { exit, outputs, events } = yield* runProgram({
				runner: { RUNNER_OS: "Windows" },
				plan: planOf([op("a", "true")]),
			});
			assert.instanceOf(failureOf(exit), UnsupportedRunnerError);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			assert.deepStrictEqual(
				resultPayload(outputs).operations.map((entry) => entry.conclusion),
				["skipped"],
			);
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(
				events.map((event) => event.type),
				["run-finished"],
			);
		}),
	);

	it.live("refuses a Windows runner before the checkout", () =>
		Effect.gen(function* () {
			const { exit, outputs, events, checkout } = yield* runProgram({
				runner: { RUNNER_OS: "Windows" },
				plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
			});
			assert.instanceOf(failureOf(exit), UnsupportedRunnerError);
			// Nothing was fetched into the workspace.
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			const payload = resultPayload(outputs);
			assert.isUndefined(payload.checkout);
			assert.deepStrictEqual(
				payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
				["a:skipped", "b:skipped"],
			);
			assert.deepStrictEqual(
				events.map((event) => event.type),
				["run-finished"],
			);
		}),
	);

	// A plan with `setup` whose run ends before the setup phase must not reach it: nothing is installed for a plan
	// that cannot run, and no phase after the failed one is recorded.
	it.live("a plan with setup whose checkout fails never reaches the setup phase: nothing is installed", () =>
		Effect.gen(function* () {
			const calls: Array<ProvisionCall> = [];
			const { exit, outputs, groups } = yield* runProgram({
				plan: planOf([op("a", "true")], { ...withCheckout, ...withSetup }),
				checkout: Checkout.recording(new CheckoutRefNotFoundError({ ref: REF })),
				installer: recordingInstaller(
					calls,
					() => new ToolInstallerError({ reason: "downloadFailed", subject: "node" }),
				),
			});
			assert.instanceOf(failureOf(exit), CheckoutStepError);
			assert.deepStrictEqual(calls, []);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:failure"]);
			assert.isUndefined(resultPayload(outputs).setup);
			assert.deepStrictEqual(groups, ["Plan", "Checkout"]);
		}),
	);

	it.live("a plan with setup on a refused runner never reaches the checkout or the setup phase", () =>
		Effect.gen(function* () {
			const calls: Array<ProvisionCall> = [];
			const { exit, outputs, checkout, groups } = yield* runProgram({
				runner: { RUNNER_OS: "Windows" },
				plan: planOf([op("a", "true")], { ...withCheckout, ...withSetup }),
				installer: recordingInstaller(
					calls,
					() => new ToolInstallerError({ reason: "downloadFailed", subject: "node" }),
				),
			});
			assert.instanceOf(failureOf(exit), UnsupportedRunnerError);
			assert.deepStrictEqual(calls, []);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			assert.isUndefined(resultPayload(outputs).setup);
			assert.deepStrictEqual(groups, ["Plan"]);
		}),
	);

	for (const name of ["GITHUB_WORKSPACE", "RUNNER_TEMP"]) {
		it.live(`an unreadable ${name} fails the operations phase with every operation skipped`, () =>
			Effect.gen(function* () {
				const { exit, outputs, events, lines } = yield* runProgram({
					runner: { [name]: "" },
					plan: planOf([op("a", "true"), op("b", "true")]),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, ActionEnvironmentError);
				if (error instanceof ActionEnvironmentError) {
					assert.strictEqual(error.reason, "missing");
					assert.strictEqual(error.name, name);
				}
				// Published before the job fails, and nothing ran: the baseline, the
				// interim after `plan`, and the final result.
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
				assert.strictEqual(conclusionOutput(outputs), "failure");
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
				assert.deepStrictEqual(
					resultPayload(outputs).operations.map((entry) => `${entry.id}:${entry.conclusion}`),
					["a:skipped", "b:skipped"],
				);
				// Only the report went out: no operation started.
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
				assert.isFalse(lines.some((line) => line.message.includes("Name of a")));
			}),
		);
	}

	it.live("an unreadable runner variable fails the operations phase before the checkout", () =>
		Effect.gen(function* () {
			const { exit, outputs, checkout } = yield* runProgram({
				runner: { RUNNER_TEMP: "" },
				plan: planOf([op("a", "true")], withCheckout),
			});
			assert.instanceOf(failureOf(exit), ActionEnvironmentError);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
		}),
	);

	describe("the setup phase", () => {
		it.live("a plan with setup fails the setup phase after the checkout, with every operation skipped", () =>
			Effect.gen(function* () {
				const { exit, outputs, events, checkout, groups, lines } = yield* runProgram({
					plan: planOf([op("a", "true"), op("b", "true")], { ...withCheckout, ...withSetup }),
					installer: failingInstaller,
				});
				const error = failureOf(exit);
				assert.instanceOf(error, SetupStepError);
				assert.strictEqual(error instanceof SetupStepError ? error.cause.component : "", "runtimes");
				assert.include(error instanceof SetupStepError ? error.message : "", "downloadFailed");
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:success", "setup:failure"]);
				// The checkout ran, then the setup opened its group; no operation did.
				assert.strictEqual(checkout.checkouts().length, 1);
				assert.deepStrictEqual(groups, ["Plan", "Checkout", "Setup"]);
				const payload = resultPayload(outputs);
				assert.deepStrictEqual(payload.setup, { runtimes: [] });
				assert.deepStrictEqual(payload.checkout, { ref: REF, sha: SHA });
				assert.deepStrictEqual(
					payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
					["a:skipped", "b:skipped"],
				);
				assert.strictEqual(payload.conclusion, "failure");
				// Published before the job fails, in order: the baseline, one after `plan`, one after
				// `checkout`, and the final result. No interim result follows the failed phase.
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
				assert.isFalse(lines.some((line) => line.message.includes("Name of a")));
			}),
		);

		it.live("a plan with setup and no checkout fails the setup phase after the plan", () =>
			Effect.gen(function* () {
				const { exit, outputs, checkout } = yield* runProgram({
					plan: planOf([op("a", "true")], withSetup),
					installer: failingInstaller,
				});
				assert.instanceOf(failureOf(exit), SetupStepError);
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
				assert.strictEqual(checkout.checkouts().length, 0);
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
			}),
		);

		describe("after a setup that succeeds", () => {
			it.live("the phases are plan, checkout, setup and operations, and the operations run", () =>
				Effect.gen(function* () {
					const { exit, outputs, groups, phases, lines, checkout, calls } = yield* runStaged((paths) =>
						recordingPlan(paths, withCheckout),
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.deepStrictEqual(phaseSummary(outputs), [
						"plan:success",
						"checkout:success",
						"setup:success",
						"operations:success",
					]);
					assert.strictEqual(conclusionOutput(outputs), "success");
					assert.strictEqual(checkout.checkouts().length, 1);
					assert.deepStrictEqual(groups.slice(0, 3), ["Plan", "Checkout", "Setup"]);
					assert.deepStrictEqual(phases, ["Operations"]);
					assert.deepStrictEqual(
						calls.map((call) => call.tool),
						["node"],
					);
					assert.isTrue(lines.some((line) => line.level === "Info" && line.message === "Set up node 22.11.0"));
					assert.deepStrictEqual(
						resultPayload(outputs).operations.map((entry) => `${entry.id}:${entry.conclusion}`),
						["a:success"],
					);
				}),
			);

			it.live("the final result lists the runtime that was set up, and the bot is told the same", () =>
				Effect.gen(function* () {
					const { outputs, events } = yield* runStaged((paths) => recordingPlan(paths));
					const expected = { runtimes: [{ name: "node", version: "22.11.0", verified: true }] } as const;
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					const finished = events.find((event) => event.type === "run-finished");
					assert.isDefined(finished);
					if (finished?.type === "run-finished") {
						assert.deepStrictEqual(finished.result.setup, expected);
					}
				}),
			);

			it.live("an interim result follows the setup phase: it says failure, and already carries setup", () =>
				Effect.gen(function* () {
					const { outputs } = yield* runStaged((paths) => recordingPlan(paths, withCheckout));
					// The baseline, then one per phase but the last (plan, checkout, setup), then the final.
					assert.strictEqual(outputs.sets.filter((entry) => entry.name === "result").length, 5);
					const afterCheckout = resultPayload(outputs, 2);
					const afterSetup = resultPayload(outputs, 3);
					assert.strictEqual(afterSetup.conclusion, "failure");
					assert.deepStrictEqual(
						afterSetup.phases.map((phase) => `${phase.name}:${phase.conclusion}`),
						["plan:success", "checkout:success", "setup:success"],
					);
					assert.deepStrictEqual(afterSetup.setup, {
						runtimes: [{ name: "node", version: "22.11.0", verified: true }],
					});
					assert.deepStrictEqual(afterSetup.checkout, { ref: REF, sha: SHA });
					// Control: the result before it has no setup, so the interim is what carries it.
					assert.isFalse("setup" in afterCheckout);
					assert.strictEqual(resultPayload(outputs).conclusion, "success");
				}),
			);

			it.live(
				"a runtime the plan gives no digest for is checked against the publisher's, and the result and event say so",
				() =>
					Effect.gen(function* () {
						const distribution = Result.getOrThrow(
							RuntimeDistribution.resolveResult("node", { version: "22.11.0", os: "linux", arch: "x64" }),
						);
						const client = checksumClient([status(200, checksumFileFor(distribution, "e".repeat(64)))]);
						const staged = yield* stageRuntime("node", versionScript("node", "22.11.0"));
						const calls: Array<ProvisionCall> = [];
						const { exit, outputs, events } = yield* runProgram({
							plan: planOf([op("a", "true")], {
								setup: new PlanSetup({ runtimes: [new SetupRuntime({ name: "node", version: "22.11.0" })] }),
							}),
							installer: recordingInstaller(calls, () => staged),
							httpClient: client.layer,
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.deepStrictEqual(
							client.requests.map((request) => request.url),
							[distribution.checksum?.url],
						);
						assert.strictEqual(calls[0]?.sha256, "e".repeat(64));
						const expected = { runtimes: [{ name: "node", version: "22.11.0", verified: true }] } as const;
						assert.deepStrictEqual(resultPayload(outputs).setup, expected);
						const finished = events.find((event) => event.type === "run-finished");
						assert.isDefined(finished);
						if (finished?.type === "run-finished") assert.deepStrictEqual(finished.result.setup, expected);
					}).pipe(Effect.provide(NodeServices.layer)),
			);

			it.live("the operations get the runtime's directory first on PATH", () =>
				Effect.gen(function* () {
					const { exit, staged, path } = yield* runStaged((paths) => recordingPlan(paths));
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.isDefined(path);
					assert.strictEqual(path?.split(":")[0], staged.binDir);
					// The rest of PATH is the runner's own, after it.
					assert.include(path ?? "", process.env.PATH ?? "/usr/bin");
				}),
			);

			it.live("an operation running node gets the installed runtime, not the machine's", () =>
				Effect.gen(function* () {
					const { version } = yield* runStaged((paths) => recordingPlan(paths));
					assert.strictEqual(version, "v22.11.0\n");
				}),
			);

			// `--version` alone cannot tell the staged node from a real Node 22.11.0 on the machine running the suite, so
			// the staged one answers anything else with a marker no real node prints, and the operation runs it.
			it.live("an operation that runs node (not only asks its version) runs the installed one", () =>
				Effect.gen(function* () {
					const { exit, version } = yield* runStaged(
						(paths) => planOf([op("a", `node -e 1 > '${paths.versionFile}'`)], { setup: SETUP_NODE }),
						"#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'v22.11.0\\n'; else printf 'FAKE-NODE-RAN\\n'; fi\n",
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(version, "FAKE-NODE-RAN\n");
				}),
			);

			it.live("a plan without a setup puts nothing in front of PATH", () =>
				Effect.gen(function* () {
					const { path, outputs } = yield* runStaged((paths) =>
						planOf([op("a", `printf '%s' "$PATH" > '${paths.pathFile}'`)]),
					);
					assert.strictEqual(path, process.env.PATH ?? "/usr/bin:/bin");
					assert.isFalse("setup" in resultPayload(outputs));
				}),
			);
		});

		describe("with a package manager", () => {
			const INTEGRITY = `sha512.${"c".repeat(128)}`;
			const SETUP_PNPM = (integrity?: string) =>
				new PlanSetup({
					runtimes: [new SetupRuntime({ name: "node", version: "22.11.0", sha256: DIGEST })],
					packageManager: new SetupPackageManager({
						name: "pnpm",
						version: "12.10.1",
						...(integrity === undefined ? {} : { integrity }),
					}),
				});

			/** A run whose setup installs a staged `node` and a staged `pnpm` (a script that prints `12.10.1`). */
			const runWithManager = (integrity?: string) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const node = yield* stageRuntime("node", versionScript("node", "22.11.0"));
						const pnpm = yield* stageManager("pnpm", managerVersionScript("12.10.1"));
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const calls: Array<InstallCall> = [];
						const run = yield* runProgram({
							plan: planOf(
								[
									op(
										"a",
										`printf '%s' "$PATH" > '${out}/path' && pnpm --version > '${out}/pnpm' && node --version > '${out}/node'`,
									),
								],
								{ setup: SETUP_PNPM(integrity) },
							),
							installer: recordingInstaller([], () => node),
							managerInstaller: recordingManagerInstaller(calls, () => ({
								...pnpm,
								verified: integrity !== undefined,
							})),
						});
						const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							node,
							pnpm,
							calls,
							path: yield* read(`${out}/path`),
							pnpmVersion: yield* read(`${out}/pnpm`),
							nodeVersion: yield* read(`${out}/node`),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			it.live("the operations get the manager's directory first on PATH, then the runtime's, and both run", () =>
				Effect.gen(function* () {
					const { exit, node, pnpm, path, pnpmVersion, nodeVersion, lines } = yield* runWithManager();
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.deepStrictEqual(path?.split(":").slice(0, 2), [pnpm.binDir, node.binDir]);
					assert.strictEqual(pnpmVersion, "12.10.1\n");
					assert.strictEqual(nodeVersion, "v22.11.0\n");
					assert.isTrue(
						lines.some((line) => line.level === "Info" && line.message === "Set up node 22.11.0, pnpm 12.10.1"),
					);
				}),
			);

			it.live(
				"the result, the interim result after setup and the event carry the manager, with the integrity when given",
				() =>
					Effect.gen(function* () {
						for (const integrity of [undefined, INTEGRITY]) {
							const { outputs, events, calls } = yield* runWithManager(integrity);
							const expected: NonNullable<RunResult["setup"]> = {
								runtimes: [{ name: "node", version: "22.11.0", verified: true }],
								packageManager: {
									name: "pnpm",
									version: "12.10.1",
									verified: integrity !== undefined,
									...(integrity === undefined ? {} : { integrity }),
								},
							};
							assert.deepStrictEqual(resultPayload(outputs).setup, expected);
							// The baseline, the interim result after plan, then after setup, then the final.
							assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
							const finished = events.find((event) => event.type === "run-finished");
							assert.isTrue(finished?.type === "run-finished");
							if (finished?.type === "run-finished") {
								assert.deepStrictEqual(finished.result.setup, expected);
							}
							assert.deepStrictEqual(
								calls.map((call) => call.pin),
								[integrity === undefined ? "pnpm@12.10.1" : `pnpm@12.10.1+${integrity}`],
							);
						}
					}),
			);

			it.live("a manager the kit cannot install fails the setup phase with the runtimes in the result", () =>
				Effect.gen(function* () {
					const { exit, outputs, events } = yield* Effect.scoped(
						Effect.gen(function* () {
							const staged = yield* stageRuntime("node", versionScript("node", "22.11.0"));
							return yield* runProgram({
								plan: planOf([op("a", "true")], { setup: SETUP_PNPM() }),
								installer: recordingInstaller([], () => staged),
								managerInstaller: recordingManagerInstaller([], () => failingManager),
							});
						}),
					).pipe(Effect.provide(NodeServices.layer));
					const error = failureOf(exit);
					assert.instanceOf(error, SetupStepError);
					if (error instanceof SetupStepError) {
						assert.strictEqual(error.cause.component, "packageManager");
						assert.include(error.message, "integrityMismatch");
					}
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
					assert.deepStrictEqual(resultPayload(outputs).setup, {
						runtimes: [{ name: "node", version: "22.11.0", verified: true }],
					});
					assert.deepStrictEqual(
						events.map((event) => event.type),
						["run-finished"],
					);
				}),
			);
		});

		describe("with tools", () => {
			const BIOME = new SetupBiomeVersion({ kind: "biome", version: "2.3.14" });
			const BATS = new SetupBats({ kind: "bats", version: "1.14.0" });
			const TOOLS = [BIOME];
			const SETUP_TOOLS = new PlanSetup({ tools: TOOLS });
			const SETUP_ALL = new PlanSetup({
				runtimes: [new SetupRuntime({ name: "node", version: "22.11.0", sha256: DIGEST })],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
				install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
				tools: TOOLS,
			});

			/**
			 * A run whose setup installs the staged tool (and, for `SETUP_ALL`, a staged `node` and `pnpm`), then one operation
			 * that records its `PATH` and what `biome --version` answers.
			 */
			const runWithTools = (setup: PlanSetup, options: { readonly failing?: ToolInstallerError } = {}) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const node = yield* stageRuntime("node", versionScript("node", "22.11.0"));
						const pnpm = yield* stageManager("pnpm", managerWithInstallScript("12.10.1", "true"));
						const tool = yield* stageBinary("biome", biomeVersionScript("2.3.14"));
						const bats = yield* stageBats(batsVersionScript("1.14.0"));
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const calls: Array<ProvisionFileCall> = [];
						const run = yield* runProgram({
							plan: planOf([op("a", `printf '%s' "$PATH" > '${out}/path' && biome --version > '${out}/version'`)], {
								setup,
							}),
							installer: recordingInstaller([], (call) => (call.tool === "bats" ? bats : node), {
								calls,
								answer: () => options.failing ?? tool,
							}),
							managerInstaller: recordingManagerInstaller([], () => pnpm),
						});
						const read = (file: string) =>
							fs.readFileString(`${out}/${file}`).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							tool,
							bats,
							node,
							pnpm,
							calls,
							path: yield* read("path"),
							version: yield* read("version"),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			it.live("a tools-only plan: the tool's directory is the only prepend, and the operation runs the tool", () =>
				Effect.gen(function* () {
					const { exit, tool, path, version, outputs, calls } = yield* runWithTools(SETUP_TOOLS);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(calls.length, 1);
					assert.strictEqual(path?.split(":")[0], tool.binDir);
					assert.strictEqual(version, "Version: 2.3.14\n");
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:success", "operations:success"]);
				}),
			);

			it.live("the final result, the interim result after setup and the event carry the tool", () =>
				Effect.gen(function* () {
					const { outputs, events, lines } = yield* runWithTools(SETUP_TOOLS);
					const expected: NonNullable<RunResult["setup"]> = {
						runtimes: [],
						tools: [{ kind: "biome", version: "2.3.14", source: "plan" }],
					};
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					// The baseline, the interim result after plan, then after setup, then the final.
					assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
					assert.strictEqual(resultPayload(outputs, 2).conclusion, "failure");
					const finished = events.find((event) => event.type === "run-finished");
					assert.isTrue(finished?.type === "run-finished");
					if (finished?.type === "run-finished") {
						assert.deepStrictEqual(finished.result.setup, expected);
					}
					assert.isTrue(lines.some((line) => line.level === "Info" && line.message === "Set up biome 2.3.14"));
				}),
			);

			it.live("with everything else the order on PATH is the manager, the runtime, then the tool", () =>
				Effect.gen(function* () {
					const { exit, path, tool, node, pnpm } = yield* runWithTools(SETUP_ALL);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.deepStrictEqual(path?.split(":").slice(0, 3), [pnpm.binDir, node.binDir, tool.binDir]);
				}),
			);

			it.live(
				"a list of [bats, biome] hands the operations BATS's directory before Biome's, and reports them in that order",
				() =>
					Effect.gen(function* () {
						const { exit, bats, tool, path, outputs, events, lines } = yield* runWithTools(
							new PlanSetup({ tools: [BATS, BIOME] }),
						);
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.deepStrictEqual(path?.split(":").slice(0, 2), [bats.binDir, tool.binDir]);
						const expected: NonNullable<RunResult["setup"]> = {
							runtimes: [],
							tools: [
								{ kind: "bats", version: "1.14.0", libraries: {} },
								{ kind: "biome", version: "2.3.14", source: "plan" },
							],
						};
						assert.deepStrictEqual(resultPayload(outputs).setup, expected);
						assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
						const finished = events.find((event) => event.type === "run-finished");
						assert.isTrue(finished?.type === "run-finished");
						if (finished?.type === "run-finished") {
							assert.deepStrictEqual(finished.result.setup, expected);
						}
						assert.isTrue(
							lines.some((line) => line.level === "Info" && line.message === "Set up bats 1.14.0, biome 2.3.14"),
						);
					}),
			);

			it.live("a tool failing after a good install fails setup: the report holds the install and no tools", () =>
				Effect.gen(function* () {
					const { exit, outputs, events, version } = yield* runWithTools(SETUP_ALL, {
						failing: new ToolInstallerError({ reason: "downloadFailed", subject: "https://example.test/tool" }),
					});
					const error = failureOf(exit);
					assert.instanceOf(error, SetupStepError);
					if (error instanceof SetupStepError) {
						assert.strictEqual(error.cause.component, "tools");
						assert.include(error.message, "downloadFailed");
					}
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
					assert.deepStrictEqual(resultPayload(outputs).setup, {
						runtimes: [{ name: "node", version: "22.11.0", verified: true }],
						packageManager: { name: "pnpm", version: "12.10.1", verified: false },
						install: { mode: "frozen", ignoreScripts: true, cache: "off" },
					});
					assert.deepStrictEqual(
						resultPayload(outputs).operations.map((operation) => `${operation.id}:${operation.conclusion}`),
						["a:skipped"],
					);
					assert.isUndefined(version);
					assert.deepStrictEqual(
						events.map((event) => event.type),
						["run-finished"],
					);
				}),
			);
		});

		describe("with a build tool", () => {
			/** A tool that builds a script into its prefix, and a check that runs it. */
			const KCOV = new SetupBuild({
				kind: "build",
				name: "kcov",
				version: "43",
				build:
					'mkdir -p "$SILK_TOOL_PREFIX/bin"; printf "#!/bin/sh\\necho kcov-43\\n" > "$SILK_TOOL_PREFIX/bin/kcov"; chmod +x "$SILK_TOOL_PREFIX/bin/kcov"',
				check: '"$SILK_TOOL_PREFIX/bin/kcov" | grep -q kcov-43',
				path: ["bin"],
				env: { KCOV_PATH: { path: "bin/kcov" } },
			});
			const SETUP_KCOV = new PlanSetup({ tools: [KCOV] });

			/** A run whose one operation records what it saw: its `PATH`, the tool's variable and what `kcov` prints. */
			const runWithBuild = (
				setup: PlanSetup,
				options: { readonly toolCache?: "empty" | "relative"; readonly operationEnv?: Record<string, string> } = {},
			) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const toolCache = yield* fs.realPath(
							yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-toolcache-" }),
						);
						const command = `printf '%s' "$PATH" > '${out}/path'; printf '%s' "\${KCOV_PATH-unset}" > '${out}/var'; printf '%s' "\${kcov_path-unset}" > '${out}/lower'; kcov > '${out}/ran'`;
						const run = yield* runProgram({
							installer: ToolInstaller.layerTest({ provisionBuild: yield* liveBuild(toolCache) }),
							plan: planOf(
								[
									new RunOperation({
										kind: "run",
										id: "a",
										name: "Name of a",
										command,
										...(options.operationEnv === undefined ? {} : { env: options.operationEnv }),
									}),
									op("b", "true"),
								],
								{ setup },
							),
							runner: {
								// The kit's test environment defaults the variable, and "" is how a test leaves one unset.
								RUNNER_TOOL_CACHE:
									options.toolCache === "empty" ? "" : options.toolCache === "relative" ? "toolcache" : toolCache,
							},
						});
						const read = (file: string) =>
							fs.readFileString(`${out}/${file}`).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							toolCache,
							path: yield* read("path"),
							variable: yield* read("var"),
							lower: yield* read("lower"),
							ran: yield* read("ran"),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			it.live("builds the tool, puts its directory first on the operations' PATH and gives them its variable", () =>
				Effect.gen(function* () {
					const { exit, toolCache, path, variable, ran, outputs } = yield* runWithBuild(SETUP_KCOV);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					const prefix = `${toolCache}/silk-build-kcov/43/x64`;
					assert.strictEqual(path?.split(":")[0], `${prefix}/bin`);
					assert.strictEqual(variable, `${prefix}/bin/kcov`);
					assert.strictEqual(ran, "kcov-43\n");
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:success", "operations:success"]);
				}),
			);

			it.live("the final result, the interim result after setup, the event and the headline carry the tool", () =>
				Effect.gen(function* () {
					const { outputs, events, lines } = yield* runWithBuild(SETUP_KCOV);
					const expected: NonNullable<RunResult["setup"]> = {
						runtimes: [],
						tools: [{ kind: "build", name: "kcov", version: "43", origin: "build", cache: "off" }],
					};
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
					assert.strictEqual(resultPayload(outputs, 2).conclusion, "failure");
					const finished = events.find((event) => event.type === "run-finished");
					assert.isTrue(finished?.type === "run-finished");
					if (finished?.type === "run-finished") assert.deepStrictEqual(finished.result.setup, expected);
					assert.isTrue(lines.some((line) => line.level === "Info" && line.message === "Set up kcov 43 (built)"));
				}),
			);

			it.live("an operation's own env wins over the tool's variable, in any case, and removes it", () =>
				Effect.gen(function* () {
					const { exit, variable, lower } = yield* runWithBuild(SETUP_KCOV, { operationEnv: { kcov_path: "mine" } });
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(
						variable,
						"unset",
						"the tool's variable stayed beside the operation's own, in another case",
					);
					assert.strictEqual(lower, "mine");
					const same = yield* runWithBuild(SETUP_KCOV, { operationEnv: { KCOV_PATH: "exact" } });
					assert.strictEqual(same.variable, "exact");
				}),
			);

			it.live("a build's commands get no Turbo access, and its own variable wins over Turbo's", () =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const toolCache = yield* fs.realPath(
							yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-toolcache-" }),
						);
						const withheld = `test -z "\${TURBO_API+x}\${TURBO_TOKEN+x}"`;
						const tool = new SetupBuild({
							kind: "build",
							name: "probe",
							version: "1",
							build: `${withheld} && mkdir -p "$SILK_TOOL_PREFIX/bin"`,
							check: withheld,
							env: { TURBO_TEAM: { path: "bin" } },
						});
						const { exit } = yield* runProgram({
							installer: ToolInstaller.layerTest({ provisionBuild: yield* liveBuild(toolCache) }),
							plan: planOf([op("a", printTurbo(`${out}/turbo`))], {
								setup: new PlanSetup({ tools: [tool] }),
								cache: TURBO_ONLY,
							}),
							runner: { RUNNER_TOOL_CACHE: toolCache },
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(
							yield* fs.readFileString(`${out}/turbo`),
							`${TURBO.api}|${TURBO.token}|${toolCache}/silk-build-probe/1/x64/bin`,
						);
					}),
				).pipe(Effect.provide(NodeServices.layer)),
			);

			it.live("a runtime's version probe and a tool's build and check do not get the job's token", () =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const toolCache = yield* fs.realPath(
							yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-toolcache-" }),
						);
						const withheld = `test -z "\${GITHUB_TOKEN+x}"`;
						// Prints another version when it sees a token, which fails setup.
						const node = yield* stageRuntime(
							"node",
							`#!/bin/sh\nif ${withheld}; then echo v22.11.0; else echo leaked; fi\n`,
						);
						const tool = new SetupBuild({
							kind: "build",
							name: "probe",
							version: "1",
							build: `${withheld} && mkdir -p "$SILK_TOOL_PREFIX/bin"`,
							check: withheld,
						});
						const build = yield* liveBuild(toolCache);
						const runtimes = recordingInstaller([], () => node);
						const installer = Layer.effect(
							ToolInstaller,
							Effect.map(ToolInstaller, (inner) => ({ ...inner, provisionBuild: build })),
						).pipe(Layer.provide(runtimes));
						const { exit } = yield* runProgram({
							supplied: WITH_TOKEN,
							installer,
							plan: planOf([tokenOp("a", printToken(`${out}/token`), true)], {
								setup: new PlanSetup({ runtimes: SETUP_NODE.runtimes ?? [], tools: [tool] }),
							}),
							runner: { RUNNER_TOOL_CACHE: toolCache },
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(yield* fs.readFileString(`${out}/token`), JOB_TOKEN);
					}),
				).pipe(Effect.provide(NodeServices.layer)),
			);

			it.live(
				"a build that fails fails setup: the result is published, every operation is skipped, one event is sent",
				() =>
					Effect.gen(function* () {
						const broken = new SetupBuild({
							kind: "build",
							name: "broken",
							version: "1",
							build: "exit 3",
							check: "true",
						});
						const { exit, outputs, events, ran } = yield* runWithBuild(new PlanSetup({ tools: [broken] }));
						const error = failureOf(exit);
						assert.instanceOf(error, SetupStepError);
						if (error instanceof SetupStepError) {
							assert.strictEqual(error.cause.component, "tools");
							assert.strictEqual(error.message, "Building broken 1 failed: its build command exited with exit code 3.");
						}
						assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
						assert.deepStrictEqual(resultPayload(outputs).setup, { runtimes: [] });
						assert.deepStrictEqual(
							resultPayload(outputs).operations.map((operation) => `${operation.id}:${operation.conclusion}`),
							["a:skipped", "b:skipped"],
						);
						assert.isUndefined(ran);
						assert.deepStrictEqual(
							events.map((event) => event.type),
							["run-finished"],
						);
					}),
			);

			for (const toolCache of ["empty", "relative"] as const) {
				it.live(`a RUNNER_TOOL_CACHE that is ${toolCache} fails setup before anything is built`, () =>
					Effect.gen(function* () {
						const { exit, outputs, toolCache: unused } = yield* runWithBuild(SETUP_KCOV, { toolCache });
						const error = failureOf(exit);
						assert.instanceOf(error, SetupStepError);
						if (error instanceof SetupStepError) assert.include(error.message, "RUNNER_TOOL_CACHE");
						assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
						assert.deepStrictEqual(resultPayload(outputs).setup, { runtimes: [] });
						assert.isFalse(existsSync(`${unused}/silk-build-kcov`));
					}),
				);
			}
		});

		describe("with an install", () => {
			const SETUP_INSTALL = new PlanSetup({
				runtimes: [new SetupRuntime({ name: "node", version: "22.11.0", sha256: DIGEST })],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
				install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
			});

			/**
			 * A run whose setup installs a staged `node` and a staged `pnpm` whose install runs `installBody` in the
			 * workspace, then one operation that appends to the order file and copies what the install wrote there.
			 */
			const runWithInstall = (
				installBody: (out: string) => string,
				extra: {
					readonly cache?: PlanCache;
					readonly dependencyCache?: Layer.Layer<DependencyCache>;
					readonly stepDebug?: boolean;
					/** Mark the operation with `githubToken` and give the run a `token` input. */
					readonly marked?: boolean;
				} = {},
			) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const node = yield* stageRuntime("node", versionScript("node", "22.11.0"));
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const pnpm = yield* stageManager("pnpm", managerWithInstallScript("12.10.1", installBody(out)));
						const command = `printf 'operation\\n' >> '${out}/order' && cat marker > '${out}/seen' && pwd -P > '${out}/opcwd' && printf '%s|%s' "$PNPM_CONFIG_STORE_DIR" "$pnpm_config_store_dir" > '${out}/storeenv' && ${printTurbo(`${out}/turbo`)} && ${printToken(`${out}/optoken`)}`;
						const run = yield* runProgram({
							...(extra.marked === true ? { supplied: WITH_TOKEN } : {}),
							plan: planOf([extra.marked === true ? tokenOp("a", command, true) : op("a", command)], {
								setup: SETUP_INSTALL,
								...(extra.cache === undefined ? {} : { cache: extra.cache }),
							}),
							installer: recordingInstaller([], () => node),
							managerInstaller: recordingManagerInstaller([], () => pnpm),
							runner: { HOME: "/home/runner" },
							...(extra.stepDebug === undefined ? {} : { stepDebug: extra.stepDebug }),
							...(extra.dependencyCache === undefined ? {} : { dependencyCache: extra.dependencyCache }),
						});
						const read = (file: string) =>
							fs.readFileString(`${out}/${file}`).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							order: yield* read("order"),
							seen: yield* read("seen"),
							cwd: yield* read("cwd"),
							operationCwd: yield* read("opcwd"),
							storeEnv: yield* read("storeenv"),
							installTurbo: yield* read("installturbo"),
							operationTurbo: yield* read("turbo"),
							installToken: yield* read("installtoken"),
							operationToken: yield* read("optoken"),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			const installing = (out: string) =>
				`pwd -P > '${out}/cwd'\nprintf 'install\\n' >> '${out}/order'\nprintf 'from the install' > marker`;

			it.live(
				"the install runs in the workspace, after setup and before the first operation, which sees its work",
				() =>
					Effect.gen(function* () {
						const { exit, order, seen, cwd, operationCwd, phases, lines } = yield* runWithInstall(installing);
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(order, "install\noperation\n");
						assert.strictEqual(seen, "from the install");
						// The workspace: the directory an operation runs in by default, and the runner's `GITHUB_WORKSPACE`.
						assert.strictEqual(cwd, operationCwd);
						assert.match(cwd ?? "", /silk-program-[^/]+\/workspace\n$/u);
						assert.deepStrictEqual(phases, ["Operations"]);
						const info = lines.filter((line) => line.level === "Info").map((line) => line.message);
						const command = info.indexOf("$ pnpm install --frozen-lockfile --ignore-scripts");
						assert.isAtLeast(command, 0, "the install's command line was not logged");
						assert.isAbove(info.indexOf("Set up node 22.11.0, pnpm 12.10.1, install (frozen)"), command);
					}),
			);

			it.live("the result, the interim result after setup and the event carry the install", () =>
				Effect.gen(function* () {
					const { outputs, events } = yield* runWithInstall(installing);
					const expected: NonNullable<RunResult["setup"]> = {
						runtimes: [{ name: "node", version: "22.11.0", verified: true }],
						packageManager: { name: "pnpm", version: "12.10.1", verified: false },
						install: { mode: "frozen", ignoreScripts: true, cache: "off" },
					};
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					// The baseline, the interim result after plan, then after setup (the interim result never claims success), then the final.
					assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
					assert.strictEqual(resultPayload(outputs, 2).conclusion, "failure");
					const finished = events.find((event) => event.type === "run-finished");
					assert.isTrue(finished?.type === "run-finished");
					if (finished?.type === "run-finished") {
						assert.deepStrictEqual(finished.result.setup, expected);
					}
				}),
			);

			it.live(
				"a failing install fails the setup phase: operations skipped, the manager in the result, no install",
				() =>
					Effect.gen(function* () {
						const { exit, outputs, events, order, seen } = yield* runWithInstall(
							(out) => `printf 'install\\n' >> '${out}/order'\nexit 1`,
						);
						const error = failureOf(exit);
						assert.instanceOf(error, SetupStepError);
						if (error instanceof SetupStepError) {
							assert.strictEqual(error.cause.component, "install");
							assert.include(error.message, "pnpm install --frozen-lockfile --ignore-scripts");
							assert.include(error.message, "exit code 1");
						}
						assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
						assert.deepStrictEqual(resultPayload(outputs).setup, {
							runtimes: [{ name: "node", version: "22.11.0", verified: true }],
							packageManager: { name: "pnpm", version: "12.10.1", verified: false },
						});
						assert.deepStrictEqual(
							resultPayload(outputs).operations.map((operation) => `${operation.id}:${operation.conclusion}`),
							["a:skipped"],
						);
						// The install ran, and the operation never did.
						assert.strictEqual(order, "install\n");
						assert.isUndefined(seen);
						assert.deepStrictEqual(
							events.map((event) => event.type),
							["run-finished"],
						);
					}),
			);

			it.live(
				"a plan with a cache restores before the install, and the result, the interim result and the event say how",
				() =>
					Effect.gen(function* () {
						const asked: Array<string> = [];
						const older = "main-store-linux-x64-pnpm@12.10.1-0123456789abcdef";
						const cache = DependencyCache.layerTest({
							restore: (request) =>
								Effect.sync(() => {
									asked.push(request.store);
									return {
										outcome: "partial",
										state: Option.some(
											new DependencyCacheState({
												paths: [request.store],
												key: "deps-store-linux-x64-pnpm@12.10.1-new",
												restoreKeys: ["deps-store-linux-x64-pnpm@12.10.1-"],
												exact: false,
												installed: false,
											}),
										),
										matched: Option.some(older),
										problem: Option.none(),
									};
								}),
						});
						const { exit, outputs, events, order, state, lines } = yield* runWithInstall(installing, {
							cache: new PlanCache({ write: "deps", read: ["main"] }),
							dependencyCache: cache,
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(order, "install\noperation\n");
						assert.deepStrictEqual(asked, ["/home/runner/.local/share/pnpm/store"]);
						const expected: NonNullable<RunResult["setup"]> = {
							runtimes: [{ name: "node", version: "22.11.0", verified: true }],
							packageManager: { name: "pnpm", version: "12.10.1", verified: false },
							install: { mode: "frozen", ignoreScripts: true, cache: "partial" },
						};
						assert.deepStrictEqual(resultPayload(outputs).setup, expected);
						assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
						const finished = events.find((event) => event.type === "run-finished");
						assert.isTrue(finished?.type === "run-finished");
						if (finished?.type === "run-finished") {
							assert.deepStrictEqual(finished.result.setup, expected);
						}
						// What `post` will read: the new key, the store, how it was restored, and that the install finished.
						const saved = JSON.parse(state.entries.get(STATE_KEYS.dependencyCache) ?? "null");
						assert.deepStrictEqual(saved, {
							paths: ["/home/runner/.local/share/pnpm/store"],
							key: "deps-store-linux-x64-pnpm@12.10.1-new",
							restoreKeys: ["deps-store-linux-x64-pnpm@12.10.1-"],
							exact: false,
							installed: true,
						});
						assert.isTrue(
							lines.some((line) => line.message === `Dependency cache: restored the newest store from ${older}`),
						);
					}),
			);

			it.live(
				"the install and the operations are told the same store: a command that runs pnpm does not open a second one",
				() =>
					Effect.gen(function* () {
						const store = "/home/runner/.local/share/pnpm/store";
						const recordsStore = (out: string) =>
							`${installing(out)}\nprintf '%s|%s' "$PNPM_CONFIG_STORE_DIR" "$pnpm_config_store_dir" > '${out}/installenv'`;
						const cache = DependencyCache.layerTest({
							restore: (request) =>
								Effect.succeed({
									outcome: "miss",
									state: Option.some(
										new DependencyCacheState({
											paths: [request.store],
											key: "deps-store-linux-x64-pnpm@12.10.1-new",
											restoreKeys: ["deps-store-linux-x64-pnpm@12.10.1-"],
											exact: false,
											installed: false,
										}),
									),
									matched: Option.none(),
									problem: Option.none(),
								}),
						});
						const { exit, storeEnv } = yield* runWithInstall(recordsStore, {
							cache: new PlanCache({ write: "deps", read: [] }),
							dependencyCache: cache,
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(storeEnv, `${store}|${store}`);
					}),
			);

			it.live("the install and the operations are given the plan's Turbo access", () =>
				Effect.gen(function* () {
					const { exit, installTurbo, operationTurbo, lines } = yield* runWithInstall(
						(out) => `${installing(out)}\n${printTurbo(`${out}/installturbo`)}`,
						{ cache: TURBO_ONLY },
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(installTurbo, GIVEN);
					assert.strictEqual(operationTurbo, GIVEN);
					for (const line of lines) assert.notInclude(line.message, TURBO.token);
				}),
			);

			it.live("the install does not get the job's token when an operation is marked", () =>
				Effect.gen(function* () {
					const { exit, installToken, operationToken } = yield* runWithInstall(
						(out) => `${installing(out)}\n${printToken(`${out}/installtoken`)}`,
						{ marked: true },
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(installToken, "unset");
					assert.strictEqual(operationToken, JOB_TOKEN);
				}),
			);

			it.live("a failing install puts the Turbo token nowhere, at Debug too", () =>
				Effect.gen(function* () {
					const run = yield* runWithInstall((out) => `${printTurbo(`${out}/installturbo`)}\nexit 1`, {
						cache: TURBO_ONLY,
						stepDebug: true,
					});
					// The controls: the install had the token and failed, and the run logged at Debug and reported.
					assert.strictEqual(run.installTurbo, GIVEN);
					assert.instanceOf(failureOf(run.exit), SetupStepError);
					assert.isTrue(run.lines.some(isDebugInputs));
					assert.isNotEmpty(run.outputs.summaries);
					assert.isNotEmpty(run.events);
					assertNowhere(TURBO.token, run);
				}),
			);

			it.live("a plan with no cache tells the operations nothing about the store", () =>
				Effect.gen(function* () {
					const { exit, storeEnv } = yield* runWithInstall(installing);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(storeEnv, "|");
				}),
			);

			it.live("a restore that goes wrong is a warning and the run still succeeds", () =>
				Effect.gen(function* () {
					const cache = DependencyCache.layerTest({
						restore: () =>
							Effect.succeed({
								outcome: "miss",
								state: Option.none(),
								matched: Option.none(),
								problem: Option.some({ operation: "restore", reason: "misconfigured" }),
							}),
					});
					const { exit, outputs, lines } = yield* runWithInstall(installing, {
						cache: new PlanCache({ write: "deps", read: [] }),
						dependencyCache: cache,
					});
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(resultPayload(outputs).conclusion, "success");
					assert.strictEqual(resultPayload(outputs).setup?.install?.cache, "miss");
					assert.strictEqual(lines.filter((line) => line.level === "Warn").length, 1);
				}),
			);
		});

		it.live("an unsupported RUNNER_ARCH fails the setup phase and names the value", () =>
			Effect.gen(function* () {
				const { exit, outputs, events } = yield* runProgram({
					runner: { RUNNER_ARCH: "S390X" },
					plan: planOf([op("a", "true")], withSetup),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, SetupStepError);
				if (error instanceof SetupStepError) {
					assert.strictEqual(error.cause.component, "host");
					// The quoted value, which the message's fixed text ("X64 and ARM64") cannot supply.
					assert.include(error.message, '"S390X"');
				}
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
				assert.deepStrictEqual(resultPayload(outputs).setup, { runtimes: [] });
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
			}),
		);

		it.live("an unreadable RUNNER_ARCH fails the setup phase, not the operations phase", () =>
			Effect.gen(function* () {
				const { exit, outputs } = yield* runProgram({
					runner: { RUNNER_ARCH: "" },
					plan: planOf([op("a", "true")], withSetup),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, SetupStepError);
				if (error instanceof SetupStepError) {
					assert.strictEqual(error.cause.component, "host");
				}
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
			}),
		);

		it.live("a plan without setup needs no RUNNER_ARCH, logs the skipped line and records no setup", () =>
			Effect.gen(function* () {
				const { exit, outputs, lines, groups } = yield* runProgram({
					runner: { RUNNER_ARCH: "" },
					plan: planOf([op("a", "true")]),
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.isTrue(lines.some((line) => line.message === "Step: Setup — SKIPPED: the plan has no setup section"));
				assert.isFalse(groups.includes("Setup"));
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:success"]);
				assert.isFalse("setup" in resultPayload(outputs));
			}),
		);
	});

	it.live("reads only the variables it uses: an unrelated broken variable does not stop the run", () =>
		Effect.gen(function* () {
			// A full `github` / `runner` read would fail on either of these.
			const { exit, outputs } = yield* runProgram({
				runner: { GITHUB_RUN_ID: "x", RUNNER_ARCH: "" },
				plan: planOf([op("a", "true")]),
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(conclusionOutput(outputs), "success");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:success"]);
		}),
	);

	it.live("the token never appears in the log, at Debug either", () =>
		Effect.gen(function* () {
			const secret = "ghs_distinctive-token-value-1f3a9";
			const arrangements = [
				// A run that checks out and succeeds, and one whose checkout fails with
				// the kit's own error: every path that could carry the token in a line.
				{ plan: planOf([op("a", "true")], withCheckout) },
				{
					plan: planOf([op("a", "true")], withCheckout),
					checkout: Checkout.recording(new CheckoutAuthError({ repository: "o/r", detail: "credentials refused" })),
				},
			];
			for (const arrangement of arrangements) {
				const { lines, outputs, events, exit } = yield* runProgram({
					...arrangement,
					supplied: { ...INLINE, token: secret },
					stepDebug: true,
				});
				assert.isTrue(Exit.isSuccess(exit) || Exit.isFailure(exit));
				// The control: the level is at Debug and the decoded inputs were logged,
				// so an empty search proves something.
				assert.isTrue(lines.some(isDebugInputs), "level Debug: the decoded-inputs line must reach the log");
				for (const line of lines) {
					assert.notInclude(line.message, secret, `a ${line.level} line carries the token`);
				}
				assert.notInclude(JSON.stringify(outputs), secret);
				assert.notInclude(JSON.stringify(events), secret);
				assert.notInclude(String(exit), secret);
			}
		}),
	);

	// The runner's switch (`RUNNER_DEBUG=1` lowering the level) is `Action.run`'s, not the program's:
	// this suite drives `makeProgram` directly, so it sets the level itself and the bundle test proves
	// the switch on the real `dist/`. What it pins here is that the program logs these lines at Debug.
	it.live("the decoded inputs are logged at Debug: present at the Debug level, filtered at the default", () =>
		Effect.gen(function* () {
			const debug = yield* runProgram({ plan: planOf([op("a", "true")]), stepDebug: true });
			assert.isTrue(Exit.isSuccess(debug.exit));
			assert.isTrue(debug.lines.some(isDebugInputs), "level Debug: the debug line must reach the log");
			const quiet = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.isTrue(Exit.isSuccess(quiet.exit));
			// The control: the same program, the same line, filtered at Info.
			assert.isFalse(quiet.lines.some(isDebugInputs), "default level: the debug line must be filtered");
			assert.isTrue(quiet.lines.some((line) => line.message.startsWith("Plan resolved")));
		}),
	);
});

describe("artifacts", () => {
	const SIGNED = "https://blob.example.test/upload?sig=distinctive-signature-5f0c";

	const artifact = (name: string, retentionDays = 3) =>
		new PlanArtifact({ name, retentionDays, source: new ChangesSource({ kind: "changes" }) });

	/** A run of `command` against a real repository checked out at its one commit. */
	const runInRepository = (
		command: string,
		extra: {
			readonly artifacts?: ReadonlyArray<PlanArtifact>;
			readonly upload?: ReturnType<typeof recordingArtifact>;
			readonly setup?: PlanSetup;
			readonly installer?: Layer.Layer<ToolInstaller>;
			readonly supplied?: Record<string, string>;
			readonly runner?: Record<string, string>;
			readonly commands?: Array<ChildProcess.Command>;
			readonly managerInstaller?: Layer.Layer<PackageManagerInstaller>;
			/** A prod build left in the repository, uncommitted. */
			readonly built?: ReadonlyArray<BuiltPackage>;
		} = {},
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const repository = yield* makeRepository("printf 'one\\n' > kept");
				if (extra.built !== undefined) yield* writeBuild(repository.workspace, extra.built);
				const upload = extra.upload ?? recordingArtifact();
				const run = yield* runProgram({
					plan: new Plan({
						$schema: PlanIdentity.$id,
						id: "pln_1",
						checkout: new PlanCheckout({ ref: REF, sha: repository.commit }),
						operations: [op("a", command)],
						...(extra.artifacts === undefined ? {} : { artifacts: extra.artifacts }),
						...(extra.setup === undefined ? {} : { setup: extra.setup }),
					}),
					checkout: Checkout.recording(
						new CheckoutResult({ ref: REF, commit: repository.commit, path: ".", repository: landed.repository }),
					),
					workspace: repository.workspace,
					artifact: upload.layer,
					...(extra.installer === undefined ? {} : { installer: extra.installer }),
					...(extra.supplied === undefined ? {} : { supplied: extra.supplied }),
					...(extra.runner === undefined ? {} : { runner: extra.runner }),
					...(extra.commands === undefined ? {} : { commands: extra.commands }),
					...(extra.managerInstaller === undefined ? {} : { managerInstaller: extra.managerInstaller }),
				});
				const uploadedDirectories = yield* Effect.forEach(upload.uploads, (call) => fs.exists(call.rootDirectory));
				return { ...run, upload, repository, uploadedDirectories };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("uploads the changes under the name and the run attempt, and names what was uploaded in the result", () =>
		Effect.gen(function* () {
			const run = yield* runInRepository("printf 'two\\n' > added", {
				artifacts: [artifact("changes", 5), artifact("again")],
				supplied: WITH_TOKEN,
			});
			assert.isTrue(Exit.isSuccess(run.exit), Exit.isFailure(run.exit) ? Cause.pretty(run.exit.cause) : "");
			assert.deepStrictEqual(
				run.upload.uploads.map((call) => [call.name, call.retentionDays]),
				[
					["changes-2", 5],
					["again-2", 3],
				],
			);
			const [first] = run.upload.uploads;
			assert.isDefined(first);
			if (first === undefined) return;
			assert.deepStrictEqual(first.files, [`${first.rootDirectory}/changes.json`]);
			assert.deepStrictEqual(JSON.parse(new TextDecoder().decode(first.bytes)), {
				$schema: ChangesIdentity.$id,
				commit: run.repository.commit,
				files: [{ path: "added", content: "two\n" }],
			});
			const digest = createHash("sha256").update(first.bytes).digest("hex");
			assert.deepStrictEqual(resultPayload(run.outputs).artifacts, [
				{ name: "changes-2", id: 41, digest, size: first.bytes.length },
				{ name: "again-2", id: 42, digest, size: first.bytes.length },
			]);
			assert.deepStrictEqual(run.uploadedDirectories, [false, false]);
			assert.deepStrictEqual(phaseSummary(run.outputs), [
				"plan:success",
				"checkout:success",
				"operations:success",
				"artifacts:success",
			]);
			assert.strictEqual(conclusionOutput(run.outputs), "success");
			// The result before the upload says the run is not over.
			const before = run.outputs.sets.filter((entry) => entry.name === "conclusion").map((entry) => entry.value);
			assert.strictEqual(before.at(-2), "failure");
			assert.include(run.groups, "Artifacts");
		}),
	);

	it.live("skips the phase for a plan with no artifacts", () =>
		Effect.gen(function* () {
			const run = yield* runInRepository("printf 'two\\n' > added", { supplied: WITH_TOKEN });
			assert.isTrue(Exit.isSuccess(run.exit), Exit.isFailure(run.exit) ? Cause.pretty(run.exit.cause) : "");
			assert.isTrue(run.lines.some((line) => line.message === "Step: Artifacts — SKIPPED: the plan has no artifacts"));
			assert.deepStrictEqual(run.upload.uploads, []);
			assert.isUndefined(resultPayload(run.outputs).artifacts);
			assert.deepStrictEqual(phaseSummary(run.outputs), ["plan:success", "checkout:success", "operations:success"]);
		}),
	);

	it.live("skips the phase when an operation did not succeed", () =>
		Effect.gen(function* () {
			for (const supplied of [WITH_TOKEN, { ...DISPATCHED, token: "t" }]) {
				const run = yield* runInRepository("printf 'two\\n' > added; exit 1", {
					artifacts: [artifact("changes")],
					supplied,
				});
				assert.isTrue(
					run.lines.some((line) => line.message === "Step: Artifacts — SKIPPED: an operation did not succeed"),
				);
				assert.deepStrictEqual(run.upload.uploads, []);
				assert.isUndefined(resultPayload(run.outputs).artifacts);
				assert.notInclude(phaseSummary(run.outputs).join(" "), "artifacts");
			}
		}),
	);

	/** Asserts a run whose artifacts phase failed: the job, the result and the bot all say so. */
	const assertFailed = (run: Effect.Success<ReturnType<typeof runInRepository>>) => {
		const error = failureOf(run.exit);
		assert.instanceOf(error, ArtifactStepError);
		assert.deepStrictEqual(phaseSummary(run.outputs).slice(-2), ["operations:success", "artifacts:failure"]);
		assert.strictEqual(conclusionOutput(run.outputs), "failure");
		const finished = run.events.find((event) => event.type === "run-finished");
		assert.isTrue(finished?.type === "run-finished");
		if (finished?.type === "run-finished") assert.strictEqual(finished.result.conclusion, "failure");
		return error as ArtifactStepError;
	};

	it.live("a refusal fails the job of an inline and of a dispatched plan, and uploads nothing", () =>
		Effect.gen(function* () {
			for (const supplied of [WITH_TOKEN, { ...DISPATCHED, token: "t" }]) {
				const run = yield* runInRepository("ln -s kept link", { artifacts: [artifact("changes")], supplied });
				const error = assertFailed(run);
				assert.strictEqual(error.reason, "symlink");
				assert.include(error.message, '"link"');
				assert.deepStrictEqual(run.upload.uploads, []);
				assert.isUndefined(resultPayload(run.outputs).artifacts);
			}
		}),
	);

	it.live("a failed upload fails a dispatched plan's job and shows no address or response", () =>
		Effect.gen(function* () {
			const upload = recordingArtifact(() => leakyUploadError(SIGNED));
			const run = yield* runInRepository("true", {
				artifacts: [artifact("changes")],
				upload,
				supplied: { ...DISPATCHED, token: "t" },
			});
			const error = assertFailed(run);
			assert.strictEqual(error.message, "Cannot upload the artifact changes-2: transferFailed (status 403).");
			assert.isUndefined(resultPayload(run.outputs).artifacts);
			assertNowhere("distinctive-signature-5f0c", run);
			assert.notInclude(inspect(run.exit, { depth: 20 }), "distinctive-signature-5f0c");
		}),
	);

	it.live("keeps in the result what was uploaded before an upload failed", () =>
		Effect.gen(function* () {
			const upload = recordingArtifact((name) => (name === "second-2" ? leakyUploadError(SIGNED) : undefined));
			const run = yield* runInRepository("true", {
				artifacts: [artifact("first"), artifact("second"), artifact("third")],
				upload,
				supplied: WITH_TOKEN,
			});
			assertFailed(run);
			assert.deepStrictEqual(
				resultPayload(run.outputs).artifacts?.map((entry) => entry.name),
				["first-2"],
			);
			assert.deepStrictEqual(
				upload.uploads.map((call) => call.name),
				["first-2", "second-2"],
			);
		}),
	);

	/** A node runtime that answers its version and otherwise is the node running this suite, so the fake npm runs. */
	const PACKING_NODE = `#!/bin/sh
if [ "$1" = "--version" ]; then echo v22.11.0; exit 0; fi
exec '${process.execPath}' "$@"
`;

	/** A run of a plan that packs `okfit`, which the operation builds nothing of: the build is already on disk. */
	const packingRun = (supplied: Record<string, string>, built: Partial<BuiltPackage> = {}) =>
		Effect.gen(function* () {
			const staged = yield* stageRuntime("node", PACKING_NODE);
			const npm = yield* stageNpm;
			return yield* runInRepository("true", {
				artifacts: [
					new PlanArtifact({
						name: "release",
						retentionDays: 1,
						source: new PackagesSource({
							kind: "packages",
							npm: NPM,
							packages: [{ name: "okfit", version: "1.0.0", path: "packages/okfit" }],
						}),
					}),
				],
				setup: SETUP_NODE,
				installer: recordingInstaller([], () => staged),
				managerInstaller: npm.layer,
				built: [{ path: "packages/okfit", name: "okfit", version: "1.0.0", ...built }],
				supplied,
			});
		}).pipe(Effect.provide(NodeServices.layer));

	it.live("packs what the plan lists, uploads the files and their index and says so in the result", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const run = yield* packingRun(WITH_TOKEN);
				assert.isTrue(Exit.isSuccess(run.exit), Exit.isFailure(run.exit) ? Cause.pretty(run.exit.cause) : "");
				assert.deepStrictEqual(
					run.upload.uploads.map((call) => call.name),
					["release-2", "release-index-2"],
				);
				assert.deepStrictEqual(
					resultPayload(run.outputs).artifacts?.map((entry) => entry.name),
					["release-2", "release-index-2"],
				);
				assert.deepStrictEqual(resultPayload(run.outputs).packages, [
					{ name: "okfit", version: "1.0.0", conclusion: "packed" },
				]);
				assert.strictEqual(conclusionOutput(run.outputs), "success");
				assert.strictEqual(phaseSummary(run.outputs).at(-1), "artifacts:success");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("answers a package that is not packed: the job fails for an inline plan and not for a dispatched one", () =>
		Effect.scoped(
			Effect.gen(function* () {
				for (const supplied of [WITH_TOKEN, { ...DISPATCHED, token: "t" }]) {
					const run = yield* packingRun(supplied, { targets: null });
					if (supplied === WITH_TOKEN) {
						const error = failureOf(run.exit);
						assert.instanceOf(error, PackFailedError);
						assert.include((error as PackFailedError).message, "okfit (not-built)");
					} else {
						assert.isTrue(Exit.isSuccess(run.exit), Exit.isFailure(run.exit) ? Cause.pretty(run.exit.cause) : "");
						assert.isTrue(run.lines.some((line) => line.message.includes("The job does not fail")));
					}
					assert.deepStrictEqual(run.upload.uploads, []);
					assert.strictEqual(conclusionOutput(run.outputs), "failure");
					assert.strictEqual(phaseSummary(run.outputs).at(-1), "artifacts:failure");
					assert.isUndefined(resultPayload(run.outputs).artifacts);
					assert.deepStrictEqual(resultPayload(run.outputs).packages, [
						{ name: "okfit", version: "1.0.0", conclusion: "failed", reason: "not-built" },
					]);
					const finished = run.events.find((event) => event.type === "run-finished");
					assert.isTrue(finished?.type === "run-finished");
					if (finished?.type === "run-finished") assert.strictEqual(finished.result.conclusion, "failure");
				}
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("runs git without the action's own variables", () =>
		Effect.gen(function* () {
			const commands: Array<ChildProcess.Command> = [];
			yield* runInRepository("printf x > added", {
				artifacts: [artifact("changes")],
				commands,
				supplied: WITH_TOKEN,
				runner: {
					INPUT_TOKEN: "t",
					STATE_x: "s",
					ACTIONS_RUNTIME_TOKEN: "runtime",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc",
					GITHUB_OUTPUT: "/o",
					GITHUB_ENV: "/e",
					KEPT_VARIABLE: "kept",
				},
			});
			const spawned = commands.flatMap((command) =>
				command._tag === "StandardCommand" && command.command === "git" ? [command.options] : [],
			);
			assert.isNotEmpty(spawned);
			for (const options of spawned) {
				assert.strictEqual(options.extendEnv, false);
				const env = options.env ?? {};
				assert.strictEqual(env.KEPT_VARIABLE, "kept");
				for (const name of [
					"INPUT_TOKEN",
					"STATE_x",
					"ACTIONS_RUNTIME_TOKEN",
					"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
					"GITHUB_OUTPUT",
					"GITHUB_ENV",
				]) {
					assert.notProperty(env, name);
				}
			}
		}),
	);
});

const TARBALL = "packed bytes";
const PUBLISHED = `sha512-${createHash("sha512").update(TARBALL).digest("base64")}`;

describe("a publish plan", () => {
	const planFor = (registry: string) =>
		new Plan({
			$schema: PlanIdentity.$id,
			id: "pln_1",
			setup: new PlanSetup({
				runtimes: [new SetupRuntime({ name: "node", version: "22.11.0", sha256: DIGEST })],
				packageManager: new SetupPackageManager({
					name: "npm",
					version: "11.6.2",
					integrity: `sha512.${"a".repeat(128)}`,
				}),
			}),
			publish: new PlanPublish({
				artifactId: 42,
				maxBytes: 1024,
				packages: [
					{
						name: "okfit",
						version: "1.0.0",
						dependsOn: [],
						requires: [],
						targets: [
							{
								name: "okfit",
								registry,
								access: "public",
								provenance: true,
								file: "okfit-1.0.0.tgz",
								sha256: createHash("sha256").update(TARBALL).digest("hex"),
								integrity: PUBLISHED,
							},
						],
					},
				],
			}),
			operations: [],
		});

	/**
	 * A run of the publish plan with a staged node and npm. The npm is a real program: `publish` succeeds, unless
	 * `npmFails`, and leaves a mark the registry double reads.
	 */
	const publishing = (supplied: Record<string, string>, npmFails = false, registry = "https://registry.npmjs.org/") =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const marks = yield* fs.makeTempDirectoryScoped({ prefix: "silk-published-" });
				const node = yield* stageRuntime("node", versionScript("node", "22.11.0"));
				const npm = yield* stageManager(
					"npm",
					managerWithInstallScript("11.6.2", npmFails ? "exit 1" : `: > '${marks}/done'`),
				);
				const installer = Layer.effect(
					ToolInstaller,
					Effect.map(ToolInstaller, (provided) => ({
						...provided,
						extractZip: (_archive: string, options?: ExtractOptions) =>
							fs
								.makeDirectory(options?.destination ?? "", { recursive: true })
								.pipe(
									Effect.andThen(fs.writeFileString(`${options?.destination}/okfit-1.0.0.tgz`, TARBALL)),
									Effect.as(options?.destination ?? ""),
									Effect.orDie,
								),
					})),
				).pipe(Layer.provide(recordingInstaller([], () => node)));
				const run = yield* runProgram({
					plan: planFor(registry),
					supplied: { ...supplied, token: "ghs_marker" },
					runner: { GITHUB_API_URL: "https://api.example.test", GITHUB_REPOSITORY: "okfit/okfit" },
					installer,
					managerInstaller: recordingManagerInstaller([], () => npm),
					httpClient: Layer.succeed(
						HttpClient.HttpClient,
						HttpClient.make((request, url) =>
							Effect.succeed(
								HttpClientResponse.fromWeb(
									request,
									url.host === "api.example.test"
										? new Response(null, { status: 302, headers: { location: "https://blob.example.test/a" } })
										: new Response("zip"),
								),
							),
						),
					),
					issuer: OidcTokenIssuer.layerTest({
						token: () => Effect.fail(new OidcTokenError({ reason: "unavailable" })),
					}),
					registry: NpmRegistry.layerTest({
						version: (name, version) =>
							Effect.map(Effect.orDie(fs.exists(`${marks}/done`)), (done) =>
								done
									? Option.some(PublishedVersion.make({ name, version, integrity: PUBLISHED as never }))
									: Option.none(),
							),
					}),
				});
				return run;
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("sets up, publishes, reports the package and then the run, and runs nothing else", () =>
		Effect.gen(function* () {
			const run = yield* publishing(DISPATCHED);
			assert.isTrue(Exit.isSuccess(run.exit), Exit.isFailure(run.exit) ? Cause.pretty(run.exit.cause) : "");
			assert.deepStrictEqual(phaseSummary(run.outputs), ["plan:success", "setup:success", "publish:success"]);
			assert.strictEqual(conclusionOutput(run.outputs), "success");
			assert.deepStrictEqual(
				run.events.map((event) => event.type),
				["package-finished", "run-finished"],
			);
			const finished = run.events.at(-1);
			assert.isTrue(finished?.type === "run-finished");
			if (finished?.type === "run-finished") {
				assert.deepStrictEqual(
					finished.result.publish?.map((each) => each.conclusion),
					["published"],
				);
			}
			for (const skipped of ["Step: Checkout — SKIPPED", "Step: Operations — SKIPPED", "Step: Artifacts — SKIPPED"]) {
				assert.isTrue(
					run.lines.some((entry) => entry.message.startsWith(skipped)),
					skipped,
				);
			}
		}),
	);

	it.live("hands the identity-registries input to the publish, which mints for a listed registry", () =>
		Effect.gen(function* () {
			const run = yield* publishing(
				{ ...DISPATCHED, "identity-registries": "https://pnpr.example.test = aud" },
				false,
				"https://pnpr.example.test/",
			);
			assert.deepStrictEqual(phaseSummary(run.outputs), ["plan:success", "setup:success", "publish:failure"]);
			assert.isTrue(run.lines.some((entry) => entry.message.includes("id-token: write")));
		}),
	);

	it.live("fails the publish phase for a package that was not published, and the job only for an inline plan", () =>
		Effect.gen(function* () {
			const dispatched = yield* publishing(DISPATCHED, true);
			assert.isTrue(Exit.isSuccess(dispatched.exit));
			assert.deepStrictEqual(phaseSummary(dispatched.outputs), ["plan:success", "setup:success", "publish:failure"]);
			assert.strictEqual(conclusionOutput(dispatched.outputs), "failure");
			const inline = yield* publishing(INLINE, true);
			assert.instanceOf(failureOf(inline.exit), PublishFailedError);
			assert.strictEqual(conclusionOutput(inline.outputs), "failure");
		}),
	);
});
