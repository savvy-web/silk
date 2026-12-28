import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { PackageManagerInstallerError } from "@effected/github-actions";
import { RuntimeDistribution } from "@effected/runtimes/distribution";
import { PlanCache, UpdateMove } from "@savvy-web/sdk/plan";
import { Effect, Exit, Layer, Option, Ref, Result } from "effect";
import { DependencyCache, DependencyCacheState } from "../../../src/setup/dependency-cache.js";
import type { Host } from "../../../src/setup/host.js";
import type { Toolchain } from "../../../src/update/toolchain.js";
import { activateToolchain, keepUpdateStore, restoreUpdateStore } from "../../../src/update/toolchain.js";
import { status } from "../../utils/bot.js";
import { actionStateTestLayer } from "../../utils/doubles.js";
import type { InstallCall } from "../../utils/package-manager.js";
import { managerVersionScript, recordingManagerInstaller, stageManager } from "../../utils/package-manager.js";
import type { ProvisionCall } from "../../utils/runtimes.js";
import {
	checksumClient,
	checksumFileFor,
	recordingInstaller,
	stageRuntime,
	versionScript,
} from "../../utils/runtimes.js";

const LINUX: Host = { platform: "linux", arch: "x64" };

const current: Toolchain = {
	manager: { name: "pnpm", version: "12.29.0", binDir: Option.some("/old/pnpm"), verified: false },
	runtimes: [{ name: "node", version: "26.13.0", binDir: "/old/node", verified: false }],
	pathPrepends: ["/old/pnpm", "/old/node", "/tools/biome"],
};

const move = (kind: "runtime" | "package-manager", name: string, to: string) =>
	new UpdateMove({ kind, name, from: "0.0.0", to });

/** `activateToolchain` over staged installers, recording what they were asked. */
const activate = (moves: ReadonlyArray<UpdateMove>) =>
	Effect.gen(function* () {
		const node = yield* stageRuntime("node", versionScript("node", "26.14.0"));
		const pnpm = yield* stageManager("pnpm", managerVersionScript("12.31.0"));
		const runtimeCalls: Array<ProvisionCall> = [];
		const managerCalls: Array<InstallCall> = [];
		const distribution = Result.getOrThrow(
			RuntimeDistribution.resolveResult("node", { version: "26.14.0", os: "linux", arch: "x64" }),
		);
		const client = checksumClient([status(200, checksumFileFor(distribution, "e".repeat(64)))]);
		const toolchain = yield* activateToolchain({
			moves,
			current,
			host: LINUX,
			environment: {},
			tempDirectory: node.directory,
		}).pipe(
			Effect.provide(
				Layer.mergeAll(
					recordingInstaller(runtimeCalls, () => node),
					recordingManagerInstaller(managerCalls, () => pnpm),
					client.layer,
				),
			),
		);
		return { toolchain, node, pnpm, runtimeCalls, managerCalls };
	});

describe("activateToolchain", () => {
	it.live("installs nothing when neither pnpm nor Node moved", () =>
		Effect.gen(function* () {
			const { toolchain, runtimeCalls, managerCalls } = yield* activate([
				new UpdateMove({ kind: "dependency", name: "node", from: "1.0.0", to: "2.0.0" }),
				move("runtime", "bun", "1.4.0"),
				move("runtime", "node", "26.13.0"),
			]);
			assert.strictEqual(toolchain, current);
			assert.lengthOf(runtimeCalls, 0);
			assert.lengthOf(managerCalls, 0);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	it.live("installs the moved pnpm and Node and puts them first on PATH", () =>
		Effect.gen(function* () {
			const { toolchain, node, pnpm, runtimeCalls, managerCalls } = yield* activate([
				move("runtime", "node", "26.14.0"),
				move("package-manager", "pnpm", "^12.31.0"),
				move("package-manager", "pnpm", "12.31.0"),
			]);
			assert.deepStrictEqual(
				managerCalls.map((call) => call.pin),
				["pnpm@12.31.0"],
			);
			assert.strictEqual(runtimeCalls[0]?.version, "26.14.0");
			assert.strictEqual(toolchain.manager.version, "12.31.0");
			assert.deepStrictEqual(toolchain.pathPrepends, [pnpm.binDir, node.binDir, "/tools/biome"]);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	it.live("keeps the old pnpm's place when only Node moved", () =>
		Effect.gen(function* () {
			const { toolchain, node, managerCalls } = yield* activate([move("runtime", "node", "26.14.0")]);
			assert.lengthOf(managerCalls, 0);
			assert.deepStrictEqual(toolchain.pathPrepends, ["/old/pnpm", node.binDir, "/tools/biome"]);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	it.live("fails with the installer's words when pnpm cannot be installed", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				activateToolchain({
					moves: [move("package-manager", "pnpm", "12.31.0")],
					current,
					host: LINUX,
					environment: {},
					tempDirectory: "/tmp",
				}).pipe(
					Effect.provide(
						Layer.mergeAll(
							recordingInstaller([], () => {
								throw new Error("no runtime was expected");
							}),
							recordingManagerInstaller(
								[],
								() =>
									new PackageManagerInstallerError({
										reason: "downloadFailed",
										name: "pnpm",
										version: "12.31.0",
									}),
							),
							checksumClient().layer,
						),
					),
				),
			);
			assert.isTrue(Exit.isFailure(exit));
			assert.include(String(exit), "Cannot install pnpm 12.31.0");
		}).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("the update's store cache", () => {
	const cache = new PlanCache({ write: "main", read: ["main"] });
	const context = { workspace: "/repo", host: LINUX, environment: { HOME: "/home/runner" } };

	/** A cache double whose key names the manager version it was asked for. */
	const doubles = () => {
		const asked: Array<{ version: string; restore: boolean | undefined }> = [];
		const layer = DependencyCache.layerTest({
			restore: (request) =>
				Effect.sync(() => {
					asked.push({ version: request.manager.version, restore: request.cache.restore });
					const key = `key-${request.manager.version}`;
					return {
						outcome: request.cache.restore === false ? ("off" as const) : ("exact" as const),
						state: Option.some(
							new DependencyCacheState({
								paths: [request.store],
								key,
								restoreKeys: [key],
								exact: request.cache.restore !== false,
								installed: false,
							}),
						),
						matched: Option.none(),
						problem: Option.none(),
					};
				}),
		});
		return { asked, layer };
	};

	const run = (newVersion: string) =>
		Effect.gen(function* () {
			const { asked, layer } = doubles();
			const state = { entries: new Map<string, string>() };
			const saves = yield* Ref.make<ReadonlyArray<string>>([]);
			const program = Effect.gen(function* () {
				const store = yield* restoreUpdateStore(cache, current.manager, context);
				yield* Ref.update(saves, (all) => [...all, state.entries.get("dependencyCache") ?? ""]);
				yield* keepUpdateStore(store, { ...current.manager, version: newVersion }, context);
				return store;
			});
			const store = yield* program.pipe(Effect.provide(Layer.merge(layer, actionStateTestLayer(state))));
			const [restored] = yield* Ref.get(saves);
			return {
				asked,
				store,
				restored: JSON.parse(restored ?? "null"),
				kept: JSON.parse(state.entries.get("dependencyCache") ?? "null"),
			};
		});

	it.effect("restores under the old identity and leaves the save under the new one", () =>
		Effect.gen(function* () {
			const { asked, store, restored, kept } = yield* run("12.31.0");
			assert.deepStrictEqual(asked, [
				{ version: "12.29.0", restore: undefined },
				{ version: "12.31.0", restore: false },
			]);
			assert.strictEqual(restored.key, "key-12.29.0");
			assert.isFalse(restored.installed);
			assert.strictEqual(kept.key, "key-12.31.0");
			assert.isTrue(kept.installed);
			assert.isFalse(kept.exact);
			assert.strictEqual(store.environment.pnpm_config_store_dir, store.store);
		}),
	);

	it.effect("saves nothing new when the key did not change and the restore was exact", () =>
		Effect.gen(function* () {
			const { kept } = yield* run("12.29.0");
			assert.isTrue(kept.exact);
			assert.isTrue(kept.installed);
		}),
	);

	it.effect("does nothing without a cache", () =>
		Effect.gen(function* () {
			const store = yield* restoreUpdateStore(undefined, current.manager, context).pipe(
				Effect.provide(Layer.merge(DependencyCache.layerTest(), actionStateTestLayer({ entries: new Map() }))),
			);
			assert.isUndefined(store.store);
			assert.deepStrictEqual(store.environment, {});
		}),
	);
});
