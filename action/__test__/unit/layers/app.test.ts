import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { Git } from "@effected/git";
import type {
	ActionCache,
	ActionServices,
	Artifact,
	Checkout,
	OidcTokenIssuer,
	ToolInstaller,
} from "@effected/github-actions";
import { ActionEnvironment, ActionInput, ActionLogger, PackageManagerInstaller } from "@effected/github-actions";
import type { NpmRegistry } from "@effected/npm";
import type { Effect } from "effect";
import { Cause, Exit, FileSystem, Effect as Fx, Layer, Option } from "effect";
import type { HttpClient } from "effect/http";
import type { PlanSource } from "../../../src/bot/plan-source.js";
import { PlanSourceError } from "../../../src/bot/plan-source.js";
import type { Reporter } from "../../../src/bot/reporter.js";
import { PlanIdentity } from "../../../src/contract/identity.js";
import { makeAppLayer } from "../../../src/layers/app.js";
import type { checkoutLayer } from "../../../src/layers/checkout.js";
import type { dependencyCacheLayer } from "../../../src/layers/dependency-cache.js";
import type { post } from "../../../src/post.js";
import { makeProgram, program } from "../../../src/program.js";
import type { BuildCache } from "../../../src/setup/build-cache.js";
import type { DependencyCache } from "../../../src/setup/dependency-cache.js";
import { runnerInputs } from "../../utils/action-manifest.js";
import type { SentRequest } from "../../utils/bot.js";
import { fakeBot } from "../../utils/bot.js";
import type { ActionOutputsRecording, LogLine } from "../../utils/doubles.js";
import { actionOutputsTestLayer, actionStateTestLayer, captureLogger } from "../../utils/doubles.js";

/**
 * The requirement-channel proof for this action's layers.
 *
 * **The teeth are at COMPILE time.** The `it` bodies below only keep the
 * suite honest that this module was evaluated; a runtime assertion would be no
 * proof at all, because it can regress silently while a compile error cannot.
 *
 * `Action.run` is typed
 * `<E, R = never>(program: Effect<void, E, ActionServices | R>, options?: ActionRunOptions<R>)`.
 * Because `options` is optional, `R` infers to whatever the program still
 * requires and NOTHING forces a layer to be passed — so a program that resolves
 * a service nobody provides typechecks cleanly and dies on the runner as a
 * defect, before it logs anything useful.
 *
 * The proof is TWO-SIDED, and the second half is not a restatement of the
 * first. Both halves have shipped as production deaths under a clean typecheck
 * and a green suite:
 *
 * 1. The LAYER's input channel — what `makeAppLayer` still needs from its
 *    caller. A layer body that resolves a service the composition never
 *    provides lands here.
 * 2. The PROGRAM's requirement channel — what is left after `program` provides
 *    its own layers internally. A service resolved inside a STEP's body is a
 *    method-level requirement: it never enters any layer's input channel, so
 *    assertion 1 is structurally blind to it. Worse, a unit suite can be blind
 *    too, because a composition harness that supplies its own test layer is
 *    MORE capable than production — a double more complete than the real thing
 *    hides exactly the wiring bug it appears to exercise.
 */

type RequirementsOfLayer<L> = L extends Layer.Layer<infer _Out, infer _E, infer In> ? In : never;
type ProvidesOfLayer<L> = L extends Layer.Layer<infer Out, infer _E, infer _In> ? Out : never;
type ErrorOfLayer<L> = L extends Layer.Layer<infer _Out, infer E, infer _In> ? E : never;
type RequirementsOfEffect<T> = T extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;

/** Everything `makeAppLayer` still needs from its caller. */
type AppLayerRequirements = RequirementsOfLayer<ReturnType<typeof makeAppLayer>>;

/** What `program` still needs after providing `makeAppLayer` internally. */
type ProgramRequirements = RequirementsOfEffect<typeof program>;

/**
 * Both MUST be `never`. When one is not, the annotation resolves to the
 * leftover service type, `true` stops being assignable to it, and the compiler
 * error NAMES the missing service.
 */
type UnsatisfiedLayerRequirements = Exclude<AppLayerRequirements, ActionServices>;
type UnsatisfiedProgramRequirements = Exclude<ProgramRequirements, ActionServices>;

const _layerNeedsNothingBeyondActionRun: [UnsatisfiedLayerRequirements] extends [never]
	? true
	: UnsatisfiedLayerRequirements = true;

const _programNeedsNothingBeyondActionRun: [UnsatisfiedProgramRequirements] extends [never]
	? true
	: UnsatisfiedProgramRequirements = true;

type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : A) : B;

/**
 * The layer provides exactly the ten services the program resolves, and
 * cannot fail to build: every layer it composes has `never` in its error
 * channel (`OidcTokenIssuer.layerUnmasked` fails at use, not at construction), so a
 * layer-build failure is not a state the program has to handle.
 */
const _layerProvidesTheTenServices: MutuallyAssignable<
	ProvidesOfLayer<ReturnType<typeof makeAppLayer>>,
	| PlanSource
	| NpmRegistry
	| Reporter
	| Checkout
	| ToolInstaller
	| PackageManagerInstaller
	| DependencyCache
	| BuildCache
	| Artifact
	| OidcTokenIssuer
> = true;

const _layerCannotFailToBuild: [ErrorOfLayer<ReturnType<typeof makeAppLayer>>] extends [never] ? true : never = true;

/**
 * `ToolInstaller` is a service `Action.run`'s runtime does not supply, so it is
 * proven from both sides like the others.
 *
 * Layer side: the kit's live installer needs nothing beyond `ActionServices`
 * (a kit bump that added a requirement would name it here), and `makeAppLayer`
 * provides it (`_layerProvidesTheTenServices`; drop it from the layer and the
 * annotation on `makeAppLayer` stops compiling).
 *
 * Program side: the setup step resolves `ToolInstaller` inside a step body,
 * which no layer's input channel can see. The only thing that shows it is the
 * program's own requirement channel, so `makeProgram` must refuse a layer
 * function that does not provide it. The `@ts-expect-error` line is the proof:
 * it stops compiling the day the program no longer needs the installer.
 */
type UnsatisfiedInstallerRequirements = Exclude<RequirementsOfLayer<typeof ToolInstaller.layer>, ActionServices>;

const _installerLayerNeedsNothingBeyondActionRun: [UnsatisfiedInstallerRequirements] extends [never]
	? true
	: UnsatisfiedInstallerRequirements = true;

/**
 * The positive control for the `@ts-expect-error` proofs below and after: the full set of services is
 * accepted, so each of them fails only for the one service it leaves out, and not for a changed parameter type or
 * a broken import (a bare `@ts-expect-error` is satisfied by any error on the next line). No directive here.
 */
const _programAcceptsTheFullSet = (
	full: Layer.Layer<
		| OidcTokenIssuer
		| PlanSource
		| NpmRegistry
		| Reporter
		| Checkout
		| ToolInstaller
		| PackageManagerInstaller
		| DependencyCache
		| BuildCache
		| Artifact
	>,
) => makeProgram(() => full);

const _programDemandsTheInstaller = (
	withoutInstaller: Layer.Layer<
		| OidcTokenIssuer
		| PlanSource
		| NpmRegistry
		| Artifact
		| Reporter
		| Checkout
		| PackageManagerInstaller
		| DependencyCache
		| BuildCache
	>,
) =>
	// @ts-expect-error `makeProgram` needs a layer function that provides `ToolInstaller`
	makeProgram(() => withoutInstaller);

/**
 * `NpmRegistry` is what a dry run reads, over the runtime's `HttpClient`. The packing step resolves it inside its
 * body, so `makeProgram` must refuse a layer function that does not provide it.
 */
const _programDemandsTheRegistry = (
	withoutRegistry: Layer.Layer<
		| OidcTokenIssuer
		| PlanSource
		| Artifact
		| Reporter
		| Checkout
		| ToolInstaller
		| PackageManagerInstaller
		| DependencyCache
		| BuildCache
	>,
) =>
	// @ts-expect-error `makeProgram` needs a layer function that provides `NpmRegistry`
	makeProgram(() => withoutRegistry);

/** The issuer is what a publish to a listed registry mints with, resolved inside the step's body. */
const _programDemandsTheIssuer = (
	withoutIssuer: Layer.Layer<
		| PlanSource
		| NpmRegistry
		| Artifact
		| Reporter
		| Checkout
		| ToolInstaller
		| PackageManagerInstaller
		| DependencyCache
		| BuildCache
	>,
) =>
	// @ts-expect-error `makeProgram` needs a layer function that provides `OidcTokenIssuer`
	makeProgram(() => withoutIssuer);

/**
 * `PackageManagerInstaller` is proven the same way. Layer side: the kit's live installer needs
 * `ToolInstaller` and the rest of `ActionServices` and nothing else, and the app layer supplies the
 * `ToolInstaller` it caches through, so what is left of its requirements is `ActionServices`
 * (`_layerNeedsNothingBeyondActionRun`). Program side: the setup step resolves it inside a step body,
 * so `makeProgram` must refuse a layer function that does not provide it.
 */
type UnsatisfiedManagerInstallerRequirements = Exclude<
	RequirementsOfLayer<typeof PackageManagerInstaller.layer>,
	ActionServices | ToolInstaller
>;

const _managerInstallerLayerNeedsOnlyTheToolInstallerBeyondActionRun: [
	UnsatisfiedManagerInstallerRequirements,
] extends [never]
	? true
	: UnsatisfiedManagerInstallerRequirements = true;

const _programDemandsTheManagerInstaller = (
	withoutManagerInstaller: Layer.Layer<
		| OidcTokenIssuer
		| PlanSource
		| NpmRegistry
		| Artifact
		| Reporter
		| Checkout
		| ToolInstaller
		| DependencyCache
		| BuildCache
	>,
) =>
	// @ts-expect-error `makeProgram` needs a layer function that provides `PackageManagerInstaller`
	makeProgram(() => withoutManagerInstaller);

/**
 * `ActionCache` and `DependencyCache` are proven the same way, and a third time for `post`.
 *
 * Layer side: the kit's live `ActionCache` needs nothing beyond `ActionServices` (its `HttpClient` is the
 * runtime's fetch client, and the platform services are `NodeServices`), and `DependencyCache.layerActions` needs
 * the `ActionCache` and the platform and nothing else, so what `makeAppLayer` and `dependencyCacheLayer` leave of their
 * requirements is `ActionServices` (`_layerNeedsNothingBeyondActionRun` for `main`, below for `post`).
 *
 * Program side, `main`: the setup step resolves `DependencyCache` inside a step body, which no layer's input
 * channel can see, so `makeProgram` must refuse a layer function that does not provide it.
 *
 * Program side, `post`: `post` resolves `DependencyCache` and `ActionState` and nothing else. Its requirement
 * channel beyond `ActionServices` is exactly the cache, and `dependencyCacheLayer` is what provides it. A service added to
 * `post` without a layer makes the first assertion fail to compile; a layer that stops providing the cache
 * makes the second.
 */
type UnsatisfiedActionCacheRequirements = Exclude<RequirementsOfLayer<typeof ActionCache.layer>, ActionServices>;

const _actionCacheLayerNeedsNothingBeyondActionRun: [UnsatisfiedActionCacheRequirements] extends [never]
	? true
	: UnsatisfiedActionCacheRequirements = true;

type UnsatisfiedDependencyCacheRequirements = Exclude<
	RequirementsOfLayer<typeof DependencyCache.layerActions>,
	ActionServices | ActionCache
>;

const _dependencyCacheLayerNeedsOnlyTheActionCacheBeyondActionRun: [UnsatisfiedDependencyCacheRequirements] extends [
	never,
]
	? true
	: UnsatisfiedDependencyCacheRequirements = true;

const _programDemandsTheDependencyCache = (
	withoutCache: Layer.Layer<
		| OidcTokenIssuer
		| PlanSource
		| NpmRegistry
		| Artifact
		| Reporter
		| Checkout
		| ToolInstaller
		| PackageManagerInstaller
		| BuildCache
	>,
) =>
	// @ts-expect-error `makeProgram` needs a layer function that provides `DependencyCache`
	makeProgram(() => withoutCache);

/**
 * `BuildCache` is the cache of a tool the plan builds, and is proven from both sides too.
 *
 * Layer side: `BuildCache.layerActions` needs the `ActionCache` and nothing else, so what `makeAppLayer` leaves of
 * its requirements is `ActionServices` (`_layerNeedsNothingBeyondActionRun`). Program side: the setup step resolves
 * it inside the build tool's body, which no layer's input channel can see, so `makeProgram` must refuse a layer
 * function that does not provide it. `post` never builds a tool: its requirement is exactly `DependencyCache`
 * (`_postNeedsExactlyTheDependencyCache`), so the cache of a built tool is not in `post.js`.
 */
type UnsatisfiedBuildCacheRequirements = Exclude<
	RequirementsOfLayer<typeof BuildCache.layerActions>,
	ActionServices | ActionCache
>;

const _buildCacheLayerNeedsOnlyTheActionCacheBeyondActionRun: [UnsatisfiedBuildCacheRequirements] extends [never]
	? true
	: UnsatisfiedBuildCacheRequirements = true;

const _programDemandsTheBuildCache = (
	withoutBuildCache: Layer.Layer<
		| OidcTokenIssuer
		| PlanSource
		| NpmRegistry
		| Artifact
		| Reporter
		| Checkout
		| ToolInstaller
		| PackageManagerInstaller
		| DependencyCache
	>,
) =>
	// @ts-expect-error `makeProgram` needs a layer function that provides `BuildCache`
	makeProgram(() => withoutBuildCache);

/**
 * `Artifact` is the kit's upload, proven from both sides too. Layer side: `Artifact.layer` needs nothing beyond
 * `ActionServices` and cannot fail to build. Program side: the artifacts step resolves it inside its body. `post`
 * uploads nothing (`_postNeedsExactlyTheDependencyCache`).
 */
type UnsatisfiedArtifactRequirements = Exclude<RequirementsOfLayer<typeof Artifact.layer>, ActionServices>;

const _artifactLayerNeedsNothingBeyondActionRun: [UnsatisfiedArtifactRequirements] extends [never]
	? true
	: UnsatisfiedArtifactRequirements = true;

const _artifactLayerCannotFailToBuild: [ErrorOfLayer<typeof Artifact.layer>] extends [never] ? true : never = true;

const _programDemandsTheArtifact = (
	withoutArtifact: Layer.Layer<
		| OidcTokenIssuer
		| PlanSource
		| NpmRegistry
		| Reporter
		| Checkout
		| ToolInstaller
		| PackageManagerInstaller
		| DependencyCache
		| BuildCache
	>,
) =>
	// @ts-expect-error `makeProgram` needs a layer function that provides `Artifact`
	makeProgram(() => withoutArtifact);

type PostRequirementsBeyondActionRun = Exclude<RequirementsOfEffect<typeof post>, ActionServices>;

const _postNeedsExactlyTheDependencyCache: MutuallyAssignable<PostRequirementsBeyondActionRun, DependencyCache> = true;

const _dependencyCacheLayerProvidesTheCache: MutuallyAssignable<
	ProvidesOfLayer<typeof dependencyCacheLayer>,
	DependencyCache
> = true;

const _dependencyCacheLayerNeedsNothingBeyondActionRun: [
	Exclude<RequirementsOfLayer<typeof dependencyCacheLayer>, ActionServices>,
] extends [never]
	? true
	: never = true;

const _dependencyCacheLayerCannotFailToBuild: [ErrorOfLayer<typeof dependencyCacheLayer>] extends [never]
	? true
	: never = true;

/**
 * `checkoutLayer` is `Checkout.layer` over `Git.layer`, so its requirements are
 * exactly `Checkout.layer`'s without `Git` (and `Git.layer`'s own, which are a
 * subset of them). Asserted both ways, so a dropped `Git` provision (the
 * requirement would reappear) and a swallowed requirement both fail to compile.
 */
type CheckoutLayerRequirements = RequirementsOfLayer<typeof checkoutLayer>;
type KitCheckoutRequirements = RequirementsOfLayer<typeof Checkout.layer>;
type ExpectedCheckoutRequirements = Exclude<KitCheckoutRequirements, Git>;

const _checkoutLayerRequiresCheckoutLayerMinusGit: MutuallyAssignable<
	CheckoutLayerRequirements,
	ExpectedCheckoutRequirements
> = true;

/**
 * The kit's `Checkout` is git-only since round 3: it needs no `HttpClient`.
 * The two-way assertion above cannot see that on its own (it follows whatever
 * the kit requires), and an `HttpClient` that came back would be the first
 * sign of the REST client, and octokit with it, returning to the bundle. The
 * layer's requirements must not name it.
 */
const _checkoutLayerNeedsNoHttpClient: [Extract<CheckoutLayerRequirements, HttpClient.HttpClient>] extends [never]
	? true
	: never = true;

/**
 * The runtimes' checksum files are fetched over the runtime's own `HttpClient`, which `Action.run` supplies (it is a
 * member of `ActionServices`, so the proofs above accept it): the program demands it, and the app layer provides none,
 * because a client of its own would take the place of the one that refuses redirects per request (`bot/request.ts`).
 */
const _programNeedsTheRuntimeHttpClient: [HttpClient.HttpClient] extends [ProgramRequirements] ? true : never = true;
const _layerProvidesNoHttpClient: [
	Extract<ProvidesOfLayer<ReturnType<typeof makeAppLayer>>, HttpClient.HttpClient>,
] extends [never]
	? true
	: never = true;

describe("checkoutLayer", () => {
	it("requires Checkout.layer's requirements without Git", () => {
		assert.isTrue(_checkoutLayerRequiresCheckoutLayerMinusGit);
	});

	it("needs no HttpClient", () => {
		assert.isTrue(_checkoutLayerNeedsNoHttpClient);
	});
});

describe("HttpClient", () => {
	it("is demanded by the program, for the runtimes' checksums, and provided by the runtime and not by the app layer", () => {
		assert.isTrue(_programNeedsTheRuntimeHttpClient);
		assert.isTrue(_layerProvidesNoHttpClient);
	});
});

describe("makeAppLayer", () => {
	it("requires nothing beyond ActionServices, provides the ten services and cannot fail to build", () => {
		assert.isTrue(_layerNeedsNothingBeyondActionRun);
		assert.isTrue(_layerProvidesTheTenServices);
		assert.isTrue(_layerCannotFailToBuild);
		assert.isDefined(makeAppLayer({ _tag: "Inline", json: "{}" }));
	});
});

describe("ToolInstaller", () => {
	it("needs nothing beyond ActionServices, and the program demands it from its layer function", () => {
		assert.isTrue(_installerLayerNeedsNothingBeyondActionRun);
		assert.isDefined(_programDemandsTheInstaller);
	});
});

describe("PackageManagerInstaller", () => {
	it("needs only the ToolInstaller beyond ActionServices, and the program demands it from its layer function", () => {
		assert.isTrue(_managerInstallerLayerNeedsOnlyTheToolInstallerBeyondActionRun);
		assert.isDefined(_programDemandsTheManagerInstaller);
		assert.isDefined(PackageManagerInstaller.layer);
	});
});

describe("DependencyCache", () => {
	it("main's layer and post's layer need nothing beyond ActionServices, and each program demands the cache", () => {
		assert.isTrue(_actionCacheLayerNeedsNothingBeyondActionRun);
		assert.isTrue(_dependencyCacheLayerNeedsOnlyTheActionCacheBeyondActionRun);
		assert.isDefined(_programDemandsTheDependencyCache);
		assert.isTrue(_postNeedsExactlyTheDependencyCache);
		assert.isTrue(_dependencyCacheLayerProvidesTheCache);
		assert.isTrue(_dependencyCacheLayerNeedsNothingBeyondActionRun);
		assert.isTrue(_dependencyCacheLayerCannotFailToBuild);
	});
});

describe("BuildCache", () => {
	it("needs only the ActionCache beyond ActionServices, the program demands it and post does not", () => {
		assert.isTrue(_buildCacheLayerNeedsOnlyTheActionCacheBeyondActionRun);
		assert.isDefined(_programDemandsTheBuildCache);
		assert.isTrue(_postNeedsExactlyTheDependencyCache);
	});
});

describe("Artifact", () => {
	it("needs nothing beyond ActionServices, cannot fail to build, and the program demands it", () => {
		assert.isTrue(_artifactLayerNeedsNothingBeyondActionRun);
		assert.isTrue(_artifactLayerCannotFailToBuild);
		assert.isDefined(_programDemandsTheArtifact);
	});
});

describe("program", () => {
	it("resolves nothing beyond ActionServices, including inside step bodies", () => {
		// Catches the class the layer-side assertion structurally cannot: a
		// service resolved in a step METHOD, which never enters a layer's input
		// channel at all.
		assert.isTrue(_programNeedsNothingBeyondActionRun);
	});
});

/**
 * The real `program`, through the real `makeAppLayer`, over the services
 * `Action.run` would supply: the real Node platform and crypto, and a fake bot
 * for the HTTP client that dies on a request nobody queued an answer for.
 * The runner's environment carries NO OIDC request variables, the state of a
 * job without `permissions: id-token: write`.
 */
const runForReal = (supplied: Record<string, string>) =>
	Fx.scoped(
		Fx.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-app-" });
			yield* fs.makeDirectory(`${root}/workspace`);
			yield* fs.makeDirectory(`${root}/temp`);
			const outputs: ActionOutputsRecording = { sets: [], summaries: [] };
			const lines: Array<LogLine> = [];
			const sent: Array<SentRequest> = [];
			const services: Layer.Layer<ActionServices> = Layer.mergeAll(
				ActionInput.layer(runnerInputs(supplied)),
				ActionEnvironment.layerTest({
					GITHUB_WORKSPACE: `${root}/workspace`,
					RUNNER_TEMP: `${root}/temp`,
					PATH: process.env.PATH ?? "/usr/bin:/bin",
				}),
				ActionLogger.layerTest(),
				actionOutputsTestLayer(outputs),
				actionStateTestLayer({ entries: new Map() }),
				captureLogger(lines),
				NodeServices.layer,
				NodeCrypto.layerDigest,
				NodeCrypto.layerMac,
				NodeCrypto.layerSecureRandom,
				NodeCrypto.layerSignature,
				fakeBot([], sent),
			);
			const exit = yield* Fx.exit(program.pipe(Fx.provide(services)));
			return { exit, outputs, lines, sent };
		}),
	).pipe(Fx.provide(NodeServices.layer));

const inlinePlan = JSON.stringify({
	$schema: PlanIdentity.$id,
	id: "pln_1",
	operations: [{ kind: "run", id: "a", name: "A", command: "true" }],
});

describe("makeAppLayer at run time", () => {
	it.live("an inline plan builds no OIDC issuer: it runs with no ACTIONS_ID_TOKEN_REQUEST_* at all", () =>
		Fx.gen(function* () {
			const { exit, outputs, lines, sent } = yield* runForReal({ plan: inlinePlan });
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(outputs.sets.filter((entry) => entry.name === "conclusion").at(-1)?.value, "success");
			// Nothing was fetched and nothing reported: the HTTP client was never used,
			// and the no-op reporter logged no warning about an undelivered event.
			assert.deepStrictEqual(sent, []);
			assert.isFalse(lines.some((line) => line.level === "Warn"));
		}),
	);

	it.live("control: a remote plan in the same environment needs the issuer, and fails oidc", () =>
		Fx.gen(function* () {
			const { exit, sent } = yield* runForReal({ "plan-id": "pln_1", "api-url": "https://bot.example" });
			assert.isTrue(Exit.isFailure(exit));
			if (Exit.isFailure(exit)) {
				const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
				assert.instanceOf(error, PlanSourceError);
				if (error instanceof PlanSourceError) {
					assert.strictEqual(error.reason, "oidc");
				}
			}
			// The real issuer failed before any request left the runner.
			assert.deepStrictEqual(sent, []);
		}),
	);
});
