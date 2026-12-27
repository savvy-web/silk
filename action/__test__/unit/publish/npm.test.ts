import { assert, describe, it } from "@effect/vitest";
import { CommandFailedError } from "@effected/commands";
import { PackagePublish, PublishError } from "@effected/npm";
import { Effect } from "effect";
import { ChildProcess } from "effect/process";
import { PackageTarget } from "../../../src/contract/packages.js";
import { publishTarball } from "../../../src/publish/npm.js";

const target = new PackageTarget({
	name: "okfit",
	registry: "https://registry.npmjs.org",
	access: "public",
	provenance: false,
	file: "okfit-1.0.0.npm.tgz",
	sha256: "0".repeat(64),
	integrity: `sha512-${"A".repeat(86)}==`,
});

const refusedWith = (error: PublishError) =>
	publishTarball(
		PackagePublish.makeTest({ publishTarball: () => Effect.fail(error) }),
		"/tmp/okfit-1.0.0.npm.tgz",
		target,
	);

describe("publishTarball", () => {
	it.effect("answers with what npm printed", () =>
		Effect.gen(function* () {
			const answer = yield* refusedWith(new PublishError({ kind: "publish", exitCode: 1, output: "npm error E403" }));
			assert.deepStrictEqual(answer, { _tag: "Refused", alreadyPublished: false, output: "npm error E403" });
		}),
	);

	// A signal or an overrun capture leaves no `output`: what npm wrote is on the command error.
	it.effect("still says what npm printed when it was killed before it ended", () =>
		Effect.gen(function* () {
			const cause = CommandFailedError.signaled(ChildProcess.make("npm", ["publish"]), {
				signal: "SIGTERM",
				stdout: "",
				stderr: "npm error cannot publish over 1.0.0",
			});
			const answer = yield* refusedWith(new PublishError({ kind: "publish", cause }));
			assert.strictEqual(answer._tag, "Refused");
			if (answer._tag !== "Refused") return;
			assert.include(answer.output, "npm error cannot publish over 1.0.0");
			assert.include(answer.output, "publish failed");
			assert.isTrue(answer.alreadyPublished);
		}),
	);
});
