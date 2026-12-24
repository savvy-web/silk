import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment } from "@effected/github-actions";
import { Effect, FileSystem, Layer, PlatformError } from "effect";
import { ChangesSource, PackagesSource, PlanArtifact } from "../../../src/contract/plan.js";
import { runArtifacts } from "../../../src/steps/artifacts.js";
import { recordingArtifact } from "../../utils/artifact.js";
import { makeRepository, repositoryEnvironment, shell } from "../../utils/repository.js";

/** The failures of `runArtifacts` that are the runner's own; what it uploads is pinned through `program.test.ts`. */

const DECLARED = [
	new PlanArtifact({ name: "changes", retentionDays: 1, source: new ChangesSource({ kind: "changes" }) }),
];

const PACKED = new PlanArtifact({
	name: "release",
	retentionDays: 1,
	source: new PackagesSource({
		kind: "packages",
		npm: { version: "11.6.2", integrity: `sha512.${"a".repeat(128)}` },
		packages: [{ name: "okfit", version: "1.0.0", path: "." }],
	}),
});

const failureOf = (arrangement: {
	readonly declared?: ReadonlyArray<PlanArtifact>;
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
			const error = yield* runArtifacts(arrangement.declared ?? DECLARED, {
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
	// A placeholder until the action packs: the plan decodes, and nothing may pass for packed.
	it.live("refuses a packages source, which this build does not pack", () =>
		Effect.gen(function* () {
			const error = yield* failureOf({ attempt: "1", declared: [PACKED] });
			assert.strictEqual(error.reason, "unsupported", error.message);
			assert.include(error.message, "release");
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
