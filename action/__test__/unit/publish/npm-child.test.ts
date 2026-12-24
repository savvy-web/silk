import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { NpmExecutor } from "@effected/npm";
import { Effect, FileSystem } from "effect";
import { pinnedPublish } from "../../../src/operations/npm-child.js";
import { stageManager } from "../../utils/package-manager.js";

const IDENTITY = {
	ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example.test",
	ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
};

/** Runs one publish with a real npm stand-in that writes the names of its environment to a file. */
const environmentOf = (trustedPublishing: boolean) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-npm-env-" });
			const staged = yield* stageManager("npm", `#!/bin/sh\nenv > '${root}/env'\n`);
			const { publish } = yield* pinnedPublish({
				tempDirectory: root,
				environment: { PATH: "/usr/bin:/bin", ...IDENTITY },
				os: "Linux",
				pathPrepends: [staged.binDir],
				...(trustedPublishing ? { trustedPublishing: true } : {}),
			});
			yield* publish.publishTarball(`${root}/x.tgz`, {
				registry: "https://registry.npmjs.org",
				executor: NpmExecutor.ambient,
			});
			return yield* fs.readFileString(`${root}/env`);
		}),
	).pipe(Effect.provide(NodeServices.layer), Effect.provide(NodeCrypto.layerDigest));

describe("the pinned npm's environment", () => {
	it.live("gives a publish the id-token request variables", () =>
		Effect.gen(function* () {
			const env = yield* environmentOf(true);
			assert.include(env, `ACTIONS_ID_TOKEN_REQUEST_URL=${IDENTITY.ACTIONS_ID_TOKEN_REQUEST_URL}`);
			assert.include(env, `ACTIONS_ID_TOKEN_REQUEST_TOKEN=${IDENTITY.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`);
		}),
	);

	it.live("withholds them from a pack", () =>
		Effect.gen(function* () {
			const env = yield* environmentOf(false);
			assert.include(env, "PATH=");
			assert.notInclude(env, "ACTIONS_ID_TOKEN_REQUEST");
		}),
	);
});
