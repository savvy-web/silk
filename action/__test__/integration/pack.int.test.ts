/**
 * Packing with a real npm, the one beside the node running the suite: what the suites with a stand-in cannot show,
 * that npm takes the arguments it is given, answers what the kit reads, and gives the same bytes a second time.
 */

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { NpmRegistry } from "@effected/npm";
import { Effect, FileSystem, Layer } from "effect";
import { packPackages } from "../../src/artifacts/packages.js";
import { PackagesSource } from "../../src/contract/plan.js";
import { recordingManagerInstaller } from "../utils/package-manager.js";
import { NPM, writeBuild } from "../utils/packing.js";

const BIN = dirname(process.execPath);
const VERSION = execFileSync(join(BIN, "npm"), ["--version"], { encoding: "utf8" }).trim();

describe("packPackages with a real npm", () => {
	it.live("packs a scoped package, and a second time to the same bytes", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-real-npm-" }));
				const workspace = `${root}/workspace`;
				const temp = `${root}/temp`;
				yield* fs.makeDirectory(temp);
				yield* writeBuild(workspace, [
					{ path: "packages/cli", name: "@okfit/cli", version: "0.26.0", files: { "index.js": "export {};\n" } },
				]);
				const installer = recordingManagerInstaller([], () => ({ directory: BIN, binDir: BIN }));
				const source = new PackagesSource({
					kind: "packages",
					npm: { ...NPM, version: VERSION },
					packages: [{ name: "@okfit/cli", version: "0.26.0", path: "packages/cli" }],
				});
				const pack = Effect.scoped(
					packPackages(source, {
						workspace,
						commit: "0".repeat(40),
						tempDirectory: temp,
						environment: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
						os: process.platform === "darwin" ? "macOS" : "Linux",
						host: { platform: process.platform === "darwin" ? "darwin" : "linux", arch: "x64" },
						runtimes: [],
					}),
				).pipe(Effect.provide(Layer.mergeAll(installer, NpmRegistry.layerTest())));
				const digests = (made: Effect.Success<typeof pack>) =>
					made.document?.packages[0]?.files
						.filter((file) => !file.file.endsWith(".meta.tgz"))
						.map((file) => [file.file, file.sha256]);

				const first = yield* pack;
				assert.deepStrictEqual(
					first.outcomes.map((outcome) => [outcome.conclusion, outcome.reason]),
					[["packed", undefined]],
				);
				// A second run of the same commit builds the same files anew.
				yield* fs.utimes(`${workspace}/packages/cli/dist/prod/npm/pkg/index.js`, new Date(), new Date());
				const second = yield* pack;
				assert.strictEqual(digests(first)?.length, 3);
				assert.deepStrictEqual(digests(second), digests(first));
			}),
		).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))),
	);
});
