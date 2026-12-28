/**
 * The main-phase program: pure composition.
 *
 * @remarks
 * This module holds ONLY the pipeline: inputs, the phases in order (plan, checkout, setup, then either publish, for a
 * plan with `publish`, or operations and, for a plan with artifacts whose operations all succeeded, artifacts), the
 * result fold and the closing report. No I/O of its own, no formatting (that is
 * `format.ts`), no step bodies (those are `steps/*`). It is exported so tests
 * can run it against test layers without module-level execution; the entry
 * points (`main.ts`) do nothing but guard and run it.
 *
 * The logging contract: every skipped step says `Step: X — SKIPPED: <reason>`,
 * each phase logs a detect-headline, and the suite asserts on the captured log
 * stream, so the log IS the decision record.
 *
 * @module program
 */

import type {
	ActionEnvironmentError,
	ActionOutputError,
	ActionServices,
	ActionStateError,
	Artifact,
	Checkout,
	OidcTokenIssuer,
	PackageManagerInstaller,
	ToolInstaller,
} from "@effected/github-actions";
import { ActionEnvironment, ActionLogger, ActionOutputs, ActionState } from "@effected/github-actions";
import type { NpmRegistry } from "@effected/npm";
import type { ChangesDocument, PhaseResult, RunResult, UpdateOperation } from "@savvy-web/sdk/plan";
import { OperationResult, emptyResult } from "@savvy-web/sdk/plan";
import type { Config, FileSystem, Layer, Path, Stdio } from "effect";
import { Clock, Data, Effect, Option, Redacted, Ref, Result } from "effect";
import type { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import type { ArtifactStepError } from "./artifacts/changes.js";
import type { PlanSourceError } from "./bot/plan-source.js";
import { PlanSource } from "./bot/plan-source.js";
import type { Reporter } from "./bot/reporter.js";
import {
	formatCheckedOut,
	formatDecodedInputs,
	formatPackingFailed,
	formatPackingReported,
	formatPlanResolved,
	formatPublishFailed,
	formatPublishReported,
	formatRunFailed,
	formatRunFailedReported,
	formatSetUp,
	formatSkipped,
	formatUpdateUnprepared,
} from "./format.js";
import { makeAppLayer } from "./layers/app.js";
import type { PublishStepError } from "./publish/files.js";
import type { RunState } from "./run.js";
import { emptyRun, timedPhase, toResult, withPhase } from "./run.js";
import type { InputError, Inputs, PlanInput } from "./schema/inputs.js";
import { readInputs } from "./schema/inputs.js";
import { emitOutputs } from "./schema/outputs.js";
import type { BuildCache } from "./setup/build-cache.js";
import type { DependencyCache } from "./setup/dependency-cache.js";
import { turboEnvironment } from "./setup/turbo.js";
import { STATE_KEYS, StartTimeState } from "./state.js";
import type { ArtifactsContext } from "./steps/artifacts.js";
import { runArtifacts } from "./steps/artifacts.js";
import type { CheckoutStepError } from "./steps/checkout.js";
import { runCheckout } from "./steps/checkout.js";
import type { UnsupportedRunnerError } from "./steps/operations.js";
import { requireSupportedRunner, runOperations, skipAll } from "./steps/operations.js";
import { isLost, runPublish } from "./steps/publish.js";
import { report, reportPlanFailure } from "./steps/report.js";
import type { SetupStepError } from "./steps/setup.js";
import { detectHost, runSetup } from "./steps/setup.js";
import type { UpdateContext } from "./update/run.js";
import { runUpdate } from "./update/run.js";

/**
 * Raised when the operations of an inline plan ran and some did not succeed.
 *
 * @remarks
 * A dispatched plan (`plan-id`) never raises it: its verdict is the bot's, read from the result and the
 * `run-finished` event, and the job concludes success when the program ran to the end (savvy-web/systems#977).
 * An inline plan has no one else to tell, so its failed job is the verdict.
 *
 * Only that: a run that never got as far as running the operations fails with
 * the error of the phase that stopped it. `failed` lists the ids whose
 * conclusion is `failure` or `timed_out`, in plan order; a skipped operation is
 * not listed.
 */
export class RunFailedError extends Data.TaggedError("RunFailedError")<{
	readonly failed: ReadonlyArray<string>;
	readonly message: string;
}> {}

/**
 * Raised when an inline plan's packages were not all packed, so nothing was uploaded.
 *
 * @remarks
 * As {@link RunFailedError}: a dispatched plan never raises it, since its bot reads the outcomes.
 */
export class PackFailedError extends Data.TaggedError("PackFailedError")<{
	readonly failed: ReadonlyArray<string>;
	readonly message: string;
}> {}

/**
 * Raised when an inline plan's packages were not all published.
 *
 * @remarks
 * As {@link RunFailedError}: a dispatched plan never raises it, since its bot reads the outcomes.
 */
export class PublishFailedError extends Data.TaggedError("PublishFailedError")<{
	readonly failed: ReadonlyArray<string>;
	readonly message: string;
}> {}

/** Everything the phases need that `Action.run` supplies, besides what the app layer adds. */
type RuntimeServices =
	| ActionEnvironment
	| ActionLogger
	| ActionOutputs
	| ActionState
	| ChildProcessSpawner.ChildProcessSpawner
	| Digest.Digest
	| FileSystem.FileSystem
	| HttpClient.HttpClient
	| Path.Path
	| Stdio.Stdio;

/** Every way the program can fail. */
type ProgramError =
	| InputError
	| Config.ConfigError
	| ActionStateError
	| ActionOutputError
	| ActionEnvironmentError
	| PlanSourceError
	| CheckoutStepError
	| SetupStepError
	| UnsupportedRunnerError
	| ArtifactStepError
	| PublishStepError
	| PublishFailedError
	| PackFailedError
	| RunFailedError;

/** What a run with no setup hands the operations: nothing in front of `PATH` and nothing added to the environment. */
const NO_SETUP: {
	readonly pathPrepends: ReadonlyArray<string>;
	readonly setupEnvironment: Readonly<Record<string, string>>;
	readonly setup?: NonNullable<ArtifactsContext["setup"]>;
	/** What an `update` needs of the setup: the host and what was installed. */
	readonly update?: Pick<UpdateContext, "host" | "toolchain">;
} = { pathPrepends: [], setupEnvironment: {} };

/** A phase that ended the run: the state to publish and the error that fails the job. */
interface Stopped<E> {
	readonly state: RunState;
	readonly error: E;
}

/**
 * The phases, over the services the app layer supplied.
 *
 * @remarks
 * Each phase folds its result into one {@link RunState}, passed from phase to
 * phase explicitly (no variable is reassigned or closed over): a phase that
 * ends the run answers the state to publish and the error, and the one
 * `finish` ends it. The types do not check the wiring: every state is a
 * `RunState`, so passing an earlier phase's state where a later one is meant
 * compiles. After every phase but the last the state is published as an interim result (`final: false`, so it
 * says `failure`: the run is not over). A run ends in exactly one place,
 * `finish`, which publishes the final result with `emitOutputs`, tells the bot
 * through `report`, and fails the run when there is a failure to raise. Every
 * result is published before `report` and before the program fails, and never
 * from an error handler: a handler that re-published would overwrite a result
 * describing work that actually happened.
 *
 * Nothing here is uninterruptible and no interruption is caught: `Action.run`
 * interrupts the program on `SIGINT` / `SIGTERM`, so the scopes below close and
 * a running command's process group is stopped.
 */
const runPhases = (
	inputs: Inputs,
): Effect.Effect<
	void,
	| ActionOutputError
	| ActionEnvironmentError
	| PlanSourceError
	| CheckoutStepError
	| SetupStepError
	| UnsupportedRunnerError
	| ArtifactStepError
	| PublishStepError
	| PublishFailedError
	| PackFailedError
	| RunFailedError,
	| RuntimeServices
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
	Effect.gen(function* () {
		const logger = yield* ActionLogger;
		const environment = yield* ActionEnvironment;
		const source = yield* PlanSource;
		const outputs = yield* ActionOutputs;

		/**
		 * The one place a run ends: publish the final result, let `announce` tell
		 * the bot or the job summary, then fail with `failure` when there is one.
		 */
		const finish = <E>(
			state: RunState,
			announce: (result: RunResult) => Effect.Effect<void, never, ActionOutputs | Reporter>,
			failure?: E,
		) =>
			Effect.gen(function* () {
				const result = toResult(state, { final: true });
				yield* emitOutputs(result);
				yield* announce(result);
				if (failure !== undefined) {
					return yield* Effect.fail(failure);
				}
			});

		/** Publishes the state as an interim result: the run is not over. */
		const interim = (state: RunState) => emitOutputs(toResult(state, { final: false }));

		// Plan. With no plan there is nothing to run and nobody to report to: the
		// result says the phase failed, the job summary says why, and no event is
		// sent.
		const planned = yield* timedPhase(
			"plan",
			logger.group(
				"Plan",
				source.resolve.pipe(
					// The Turbo token is a credential, so it is masked the moment the plan is here, before anything the
					// action prints or runs. It cannot cover what the runner printed before the action started: the step's
					// `with:` values, an inline plan among them, so that plan's token must already be masked. A mask is
					// safe now: no command of the plan has run, so none has stopped the runner reading workflow commands
					// (the reason `layers/app.ts` leaves the OIDC tokens unmasked).
					Effect.tap((resolvedPlan) => {
						const access = resolvedPlan.cache?.turbo;
						return access === undefined ? Effect.void : outputs.setSecret(access.token);
					}),
					// The same for the job's token, when the plan marks an operation to be given it.
					Effect.tap((resolvedPlan) =>
						Option.isSome(inputs.token) &&
						resolvedPlan.operations.some((operation) => operation.kind === "run" && operation.githubToken === true)
							? outputs.setSecret(Redacted.value(inputs.token.value))
							: Effect.void,
					),
					Effect.tap((resolvedPlan) =>
						Effect.logInfo(formatPlanResolved(resolvedPlan.id, resolvedPlan.operations.length)),
					),
				),
			),
		);
		if (Result.isFailure(planned.outcome)) {
			const failure = planned.outcome.failure;
			return yield* finish(withPhase(emptyRun, planned.phase("failure")), () => reportPlanFailure(failure), failure);
		}
		const plan = planned.outcome.success;
		const announce = (result: RunResult) => report(result, plan);
		/** The run stopped before any operation could start: every operation is skipped. */
		const stopped = (from: RunState, phase: PhaseResult): RunState => ({
			...withPhase(from, phase),
			operations: skipAll(plan),
		});
		/** A phase that ended the run: the state with the failed phase folded in, and why. */
		const stop = <E>(from: RunState, phase: PhaseResult, error: E): Result.Result<never, Stopped<E>> =>
			Result.fail({ state: stopped(from, phase), error });
		// Turbo's variables, for the install and every operation; empty when the plan gave no access.
		const turbo = turboEnvironment(plan.cache?.turbo);
		const afterPlan = withPhase(
			{ ...emptyRun, planId: plan.id, turboCache: plan.cache?.turbo !== undefined },
			planned.phase("success"),
		);
		yield* interim(afterPlan);

		// What the operations need from the runner, read, and the runner vetted,
		// before anything is fetched or run: a runner that cannot run them must
		// not have had a checkout. Only the variables the operations use: a runner
		// that leaves an unrelated one unset or malformed does not stop the run.
		const prepared = yield* timedPhase(
			"operations",
			Effect.gen(function* () {
				const { workspace } = yield* environment.pickGitHub("workspace");
				const { temp, os } = yield* environment.pickRunner("temp", "os");
				yield* requireSupportedRunner(os);
				const all = yield* environment.all;
				return { workspace, tempDirectory: temp, environment: all, os };
			}),
		);
		if (Result.isFailure(prepared.outcome)) {
			return yield* finish(stopped(afterPlan, prepared.phase("failure")), announce, prepared.outcome.failure);
		}
		const context = prepared.outcome.success;

		// Checkout, when the plan has one. A failure skips every operation and is
		// still reported.
		const checkoutPhase = (from: RunState) =>
			Effect.gen(function* () {
				const spec = plan.checkout;
				if (spec === undefined) {
					yield* Effect.logInfo(formatSkipped("Checkout", "the plan has no checkout section"));
					return Result.succeed(from);
				}
				const attempt = yield* timedPhase(
					"checkout",
					logger.group(
						"Checkout",
						runCheckout(spec, inputs.token).pipe(
							Effect.tap((landed) => Effect.logInfo(formatCheckedOut(landed.ref, landed.sha))),
						),
					),
				);
				if (Result.isFailure(attempt.outcome)) {
					return stop(from, attempt.phase("failure"), attempt.outcome.failure);
				}
				const next: RunState = { ...withPhase(from, attempt.phase("success")), checkout: attempt.outcome.success };
				yield* interim(next);
				return Result.succeed(next);
			});
		const checkedOut = yield* checkoutPhase(afterPlan);
		if (Result.isFailure(checkedOut)) {
			return yield* finish(checkedOut.failure.state, announce, checkedOut.failure.error);
		}

		// Setup, when the plan has one. The host is read and vetted here, not
		// before: a plan without a setup is not refused for its `RUNNER_ARCH`. A
		// failure skips every operation, is still reported, and leaves what finished in the result.
		const setupPhase = (from: RunState) =>
			Effect.gen(function* () {
				const spec = plan.setup;
				if (spec === undefined) {
					yield* Effect.logInfo(formatSkipped("Setup", "the plan has no setup section"));
					return Result.succeed({ state: from, ...NO_SETUP });
				}
				const attempt = yield* timedPhase(
					"setup",
					logger.group(
						"Setup",
						Effect.gen(function* () {
							const host = yield* detectHost(context.os);
							const outcome = yield* runSetup(spec, {
								workspace: context.workspace,
								tempDirectory: context.tempDirectory,
								...(plan.cache === undefined ? {} : { cache: plan.cache }),
								host,
								environment: context.environment,
								turboEnvironment: turbo,
							});
							yield* Effect.logInfo(formatSetUp(outcome.report));
							return { ...outcome, host };
						}),
					),
				);
				if (Result.isFailure(attempt.outcome)) {
					const error = attempt.outcome.failure;
					return stop({ ...from, setup: error.report }, attempt.phase("failure"), error);
				}
				const {
					report: finished,
					pathPrepends,
					environment: setupEnvironment,
					host,
					runtimes,
					packageManager,
					biome,
				} = attempt.outcome.success;
				const next: RunState = { ...withPhase(from, attempt.phase("success")), setup: finished };
				yield* interim(next);
				return Result.succeed({
					state: next,
					pathPrepends,
					setupEnvironment,
					setup: { host, runtimes },
					...(packageManager === undefined
						? {}
						: { update: { host, toolchain: { manager: packageManager, runtimes, pathPrepends, biome } } }),
				});
			});
		const setUp = yield* setupPhase(checkedOut.success);
		if (Result.isFailure(setUp)) {
			return yield* finish(setUp.failure.state, announce, setUp.failure.error);
		}

		// Publish, for a plan that has it: it has no operation and no artifact, so the run ends here. A package that was
		// not published is a verdict, as a failed operation is; only a run that could not start fails a dispatched job.
		const publishPhase = (spec: NonNullable<typeof plan.publish>, from: RunState) =>
			Effect.gen(function* () {
				yield* Effect.logInfo(formatSkipped("Operations", "the plan publishes and runs no operation"));
				yield* Effect.logInfo(formatSkipped("Artifacts", "the plan has no artifacts"));
				const attempt = yield* timedPhase(
					"publish",
					logger.group(
						"Publish",
						runPublish(spec, {
							...context,
							pathPrepends: setUp.success.pathPrepends,
							token: inputs.token,
							identityRegistries: inputs.identityRegistries,
						}),
					),
				);
				if (Result.isFailure(attempt.outcome)) {
					const state = withPhase(from, attempt.phase("failure"));
					return yield* finish(state, announce, attempt.outcome.failure);
				}
				const outcomes = attempt.outcome.success;
				const lost = outcomes.filter(isLost);
				const published: RunState = {
					...withPhase(from, attempt.phase(lost.length === 0 ? "success" : "failure")),
					publish: outcomes,
				};
				const unpublished =
					lost.length > 0 && inputs.plan._tag === "Inline"
						? new PublishFailedError({ failed: lost.map(({ name }) => name), message: formatPublishFailed(lost) })
						: undefined;
				yield* finish(published, announce, unpublished);
				// Reached with packages lost only for a dispatched plan.
				if (lost.length > 0) yield* Effect.logInfo(formatPublishReported(lost));
			});
		if (plan.publish !== undefined) {
			return yield* publishPhase(plan.publish, setUp.success.state);
		}

		// Turbo's variables go under what setup added, and are there with no setup too.
		const setupEnvironment = { ...turbo, ...setUp.success.setupEnvironment };
		// What an `update` collected, for the artifacts phase: absent when it could not.
		const collected = yield* Ref.make<ChangesDocument | undefined>(undefined);
		const update = (operation: UpdateOperation) =>
			Effect.gen(function* () {
				const prepared = setUp.success.update;
				const commit = setUp.success.state.checkout?.sha;
				// The decoder refuses an update without a checkout and a package manager; this is for a plan it did not read.
				if (prepared === undefined || commit === undefined) {
					yield* Effect.logError(formatUpdateUnprepared());
					return new OperationResult({ id: operation.id, conclusion: "failure", durationMs: 0 });
				}
				const outcome = yield* runUpdate(operation, {
					...context,
					...prepared,
					commit,
					cache: plan.cache,
					turboEnvironment: turbo,
					setupEnvironment,
					token: inputs.token,
				});
				yield* Ref.set(collected, outcome.changes);
				return outcome.result;
			});

		// Operations. Each opens its own group, and the runner cannot nest groups,
		// so the phase around them is a heading.
		const ran = yield* timedPhase(
			"operations",
			logger.phase(
				"Operations",
				runOperations(
					plan,
					{
						...context,
						pathPrepends: setUp.success.pathPrepends,
						setupEnvironment,
						token: inputs.token,
					},
					update,
				),
			),
		);
		// `runOperations` has no typed failure, so the outcome is a success; `merge` reads it without a dead branch.
		const operations = Result.merge(ran.outcome);
		const failed = operations
			.filter((operation) => operation.conclusion === "failure" || operation.conclusion === "timed_out")
			.map((operation) => operation.id);
		const ended: RunState = {
			...withPhase(setUp.success.state, ran.phase(failed.length === 0 ? "success" : "failure")),
			operations,
		};

		// Artifacts, when the plan has them and every operation succeeded: what a failed or half-run plan changed is
		// nothing to commit. An `update` is the exception: whatever its conclusion, what it changed is uploaded, when
		// anything differs. The changes are against the checked-out commit, which the decoder says such a plan has.
		const artifactsPhase = (from: RunState) =>
			Effect.gen(function* () {
				const skip = (reason: string) =>
					Effect.as(Effect.logInfo(formatSkipped("Artifacts", reason)), Result.succeed(from));
				if (plan.artifacts === undefined) {
					return yield* skip("the plan has no artifacts");
				}
				const updating = plan.operations.some((operation) => operation.kind === "update");
				if (!updating && operations.some((operation) => operation.conclusion !== "success")) {
					return yield* skip("an operation did not succeed");
				}
				if (from.checkout === undefined) {
					return yield* skip("nothing was checked out");
				}
				const commit = from.checkout.sha;
				const changes = yield* Ref.get(collected);
				if (updating && changes === undefined) {
					return yield* skip("the changes of the update could not be collected");
				}
				if (updating && changes?.files.length === 0) {
					return yield* skip("nothing differs from the checked-out commit");
				}
				yield* interim(from);
				const attempt = yield* timedPhase(
					"artifacts",
					logger.group(
						"Artifacts",
						runArtifacts(plan.artifacts, {
							...context,
							commit,
							...(changes === undefined ? {} : { changes }),
							...(setup === undefined ? {} : { setup }),
						}),
					),
				);
				// A success and a failure both say what was uploaded and, once packed, what became of each package.
				const { uploaded, packages } = Result.merge(attempt.outcome);
				const unpacked = packages?.some((outcome) => outcome.conclusion === "failed") === true;
				const next: RunState = {
					...withPhase(from, attempt.phase(Result.isSuccess(attempt.outcome) && !unpacked ? "success" : "failure")),
					...(uploaded === undefined || uploaded.length === 0 ? {} : { artifacts: uploaded }),
					...(packages === undefined ? {} : { packages }),
				};
				return Result.isSuccess(attempt.outcome)
					? Result.succeed(next)
					: Result.fail({ state: next, error: attempt.outcome.failure });
			});
		const { setup } = setUp.success;
		const uploadedArtifacts = yield* artifactsPhase(ended);
		// A failed upload fails a dispatched plan's job too: the run did not finish, and the bot retries the executor.
		if (Result.isFailure(uploadedArtifacts)) {
			return yield* finish(uploadedArtifacts.failure.state, announce, uploadedArtifacts.failure.error);
		}
		const done = uploadedArtifacts.success;
		const unpacked = (done.packages ?? []).filter((outcome) => outcome.conclusion === "failed");
		// A dispatched plan's verdict is the bot's: operations that ran and failed, and packages that were not packed,
		// are reported, not a failed job (savvy-web/systems#977). An inline plan has no one else to tell, so its job is
		// the verdict.
		if (inputs.plan._tag === "Remote" && (failed.length > 0 || unpacked.length > 0)) {
			yield* finish<never>(done, announce);
			// Never both: an operation that failed leaves no packages, and an update packs none.
			return yield* Effect.logInfo(
				failed.length > 0 ? formatRunFailedReported(failed) : formatPackingReported(unpacked),
			);
		}
		const failure =
			failed.length > 0
				? new RunFailedError({ failed, message: formatRunFailed(failed) })
				: unpacked.length > 0
					? new PackFailedError({
							failed: unpacked.map((outcome) => outcome.name),
							message: formatPackingFailed(unpacked),
						})
					: undefined;
		return yield* finish(done, announce, failure);
	});

/**
 * Builds the main-phase program from a function that supplies the app's
 * services for a decoded plan input.
 *
 * @remarks
 * `program` below is this over {@link makeAppLayer}. A test passes its own
 * layers instead, so the real program, inputs, ordering and failure paths run
 * against doubles.
 *
 * **The output baseline is emitted FIRST, before any work** (before
 * `readInputs`, which is the earliest thing that can abort the run) so every
 * declared output has a value on every exit path. Later writes only ever refine
 * it. Emitting up front rather than from an `Effect.onError` handler is
 * deliberate: a failure handler that re-emitted the baseline would OVERWRITE a
 * result already published, a false statement about work that actually
 * happened. A failure after a result landed leaves that result standing.
 *
 * Failure still fails the effect (never `setFailed`-and-return), so the job's
 * verdict comes from the error channel, rendered by `Action.run`.
 *
 * The inputs are decoded and the start time saved OUTSIDE the app layer: the
 * layer depends on the decoded plan input, so it is provided to the phases
 * from here.
 *
 * Step debugging needs nothing here: `Action.run` lowers the minimum log level
 * to `Debug` under `RUNNER_DEBUG=1`.
 */
export const makeProgram = <R>(
	layerFor: (
		plan: PlanInput,
	) => Layer.Layer<
		| PlanSource
		| Reporter
		| Checkout
		| ToolInstaller
		| PackageManagerInstaller
		| DependencyCache
		| BuildCache
		| Artifact
		| NpmRegistry
		| OidcTokenIssuer,
		never,
		R
	>,
): Effect.Effect<void, ProgramError, RuntimeServices | R> =>
	Effect.gen(function* () {
		yield* emitOutputs(emptyResult);

		const inputs = yield* readInputs;
		const state = yield* ActionState;
		yield* Effect.logDebug(formatDecodedInputs(inputs));

		// Cross-phase state: `post` reports duration from this.
		// Through `Clock`, never `Date.now()`: time is a service, so a test can pin it.
		const startedAt = yield* Clock.currentTimeMillis;
		yield* state.save(STATE_KEYS.startTime, new StartTimeState({ startedAt }), StartTimeState);

		yield* runPhases(inputs).pipe(Effect.provide(layerFor(inputs.plan)));
	});

/**
 * The main-phase program `Action.run` executes: {@link makeProgram} over the
 * production app layer.
 */
export const program: Effect.Effect<void, ProgramError, RuntimeServices | ActionServices> = makeProgram(makeAppLayer);
