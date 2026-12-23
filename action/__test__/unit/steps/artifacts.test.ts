import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, Artifact } from "@effected/github-actions";
import { Effect, FileSystem, Layer, PlatformError } from "effect";
import { PlanIdentity } from "../../../src/contract/identity.js";
import { ChangesSource, Plan, PlanArtifact, PlanCheckout } from "../../../src/contract/plan.js";
import { runArtifacts } from "../../../src/steps/artifacts.js";
import { recordingArtifact } from "../../utils/artifact.js";
import { makeRepository, repositoryEnvironment, shell } from "../../utils/repository.js";

/** The failures of `runArtifacts` that are the runner's own; what it uploads is pinned through `program.test.ts`. */

const planWith = (commit: string): Plan =>
	new Plan({
		$schema: PlanIdentity.$id,
		id: "pln_1",
		checkout: new PlanCheckout({ ref: "refs/heads/main", sha: commit }),
		operations: [],
		artifacts: [
			new PlanArtifact({ name: "changes", retentionDays: 1, source: new ChangesSource({ kind: "changes" }) }),
		],
	});

const failureOf = (arrangement: {
	readonly attempt?: string;
	readonly temp?: (temp: string) => string;
	readonly faults?: (fs: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>;
}) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const repository = yield* makeRepository("true");
			shell(repository.workspace, "printf x > added");
			const upload = recordingArtifact();
			const error = yield* runArtifacts(planWith(repository.commit), {
				workspace: repository.workspace,
				commit: repository.commit,
				tempDirectory: arrangement.temp?.(repository.temp) ?? repository.temp,
				environment: repositoryEnvironment,
				os: "Linux",
			}).pipe(
				Effect.provideService(FileSystem.FileSystem, { ...fs, ...arrangement.faults?.(fs) }),
				Effect.provide(
					Layer.mergeAll(
						upload.layer,
						// An empty variable reads as missing; the double would otherwise answer a default attempt.
						ActionEnvironment.layerTest({ GITHUB_RUN_ATTEMPT: arrangement.attempt ?? "" }),
						NodeCrypto.layerDigest,
					),
				),
				Effect.flip,
			);
			assert.deepStrictEqual(upload.uploads, []);
			return error;
		}),
	).pipe(Effect.provide(NodeServices.layer));

const denied = () =>
	Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "test" }));

describe("runArtifacts", () => {
	it.live("uploads nothing, and asks for nothing, for a plan with no artifacts", () =>
		Effect.gen(function* () {
			const plan = new Plan({ $schema: PlanIdentity.$id, id: "pln_1", operations: [] });
			const uploaded = yield* runArtifacts(plan, {
				workspace: "/nonexistent",
				commit: "0".repeat(40),
				tempDirectory: "/nonexistent",
				environment: {},
				os: "Linux",
			}).pipe(
				Effect.provide(
					Layer.mergeAll(
						Artifact.layerTest(),
						ActionEnvironment.layerTest({}),
						NodeCrypto.layerDigest,
						NodeServices.layer,
					),
				),
			);
			assert.deepStrictEqual(uploaded, []);
		}),
	);

	it.live("fails without a run attempt", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({});
			assert.strictEqual(error.reason, "runner", error.message);
		}),
	);

	it.live("fails when the temp directory cannot hold the index", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ attempt: "1", temp: (temp) => `${temp}/absent` });
			assert.strictEqual(error.reason, "write", error.message);
		}),
	);

	it.live("fails when the document cannot be written", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ attempt: "1", faults: () => ({ writeFile: denied }) });
			assert.strictEqual(error.reason, "write", error.message);
		}),
	);

	it.live("fails when a changed file cannot be read, and names it", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ attempt: "1", faults: () => ({ readFile: denied }) });
			assert.strictEqual(error.reason, "read", error.message);
			assert.include(error.message, '"added"');
		}),
	);
});
