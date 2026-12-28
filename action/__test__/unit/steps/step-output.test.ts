import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { NpmConfig } from "@effected/npm";
import { MAX_STEP_OUTPUT_BYTES, UpdateStep } from "@savvy-web/sdk/plan";
import { Effect, Exit, Fiber, Layer, Redacted, Result, Schema, Sink, Stdio } from "effect";
import { ChildProcess } from "effect/process";
import { TestClock } from "effect/testing";
import { captured, knownSecrets, makeStepOutput, stepEndOf, updateStep } from "../../../src/steps/step-output.js";

const encode = (text: string) => new TextEncoder().encode(text);

/** What `output` keeps of `chunks`, all on one channel. */
const keptOf = (chunks: ReadonlyArray<string | Uint8Array>, secrets: ReadonlyArray<string> = []) => {
	const output = makeStepOutput(secrets);
	const channel = output.channel();
	for (const chunk of chunks) channel.write(typeof chunk === "string" ? encode(chunk) : chunk);
	channel.end();
	return output.text();
};

/** A `Stdio` that keeps what is written to it. */
const stdio = () => {
	const written = { stdout: "", stderr: "" };
	const sink = (stream: "stdout" | "stderr") => () =>
		Sink.forEachArray((chunks: ReadonlyArray<string | Uint8Array>) =>
			Effect.sync(() => {
				for (const chunk of chunks) {
					written[stream] += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
				}
			}),
		);
	return { written, layer: Stdio.layerTest({ stdout: sink("stdout"), stderr: sink("stderr") }) };
};

const bash = (script: string) =>
	ChildProcess.make("bash", ["--noprofile", "--norc", "-c", script], {
		stdin: "ignore",
		forceKillAfter: "1 second",
	});

describe("StepOutput", () => {
	it("keeps nothing of a step that printed nothing", () => {
		assert.isUndefined(keptOf([]));
		assert.isUndefined(keptOf(["\n\n"]));
	});

	it("takes a secret out across a chunk border", () => {
		assert.strictEqual(keptOf(["token is sup", "er-secret-value here\n"], ["super-secret-value"]), "token is *** here");
	});

	it("takes a secret out of a last line with no newline", () => {
		assert.strictEqual(keptOf(["a s3cr3t-value"], ["s3cr3t-value"]), "a ***");
	});

	it("takes out a secret an ANSI code splits", () => {
		assert.strictEqual(keptOf(["super-\u001b[31msecret\u001b[0m-value\n"], ["super-secret-value"]), "***");
	});

	it("takes out _authToken lines, authorization headers, registry tokens and credentials in URLs", () => {
		const kept = keptOf([
			"//registry.npmjs.org/:_authToken=abcdef123456\n",
			"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload\n",
			`npm_${"a".repeat(36)} and ghs_${"b".repeat(36)}\n`,
			"GET https://user:p4ssword@example.com/x and git+ssh://git@github.com/a/b\n",
		]) as string;
		assert.notInclude(kept, "abcdef123456");
		assert.notInclude(kept, "eyJhbGci");
		assert.notInclude(kept, "aaaaaaaa");
		assert.notInclude(kept, "bbbbbbbb");
		assert.notInclude(kept, "p4ssword");
		assert.include(kept, "https://***@example.com/x");
		assert.include(kept, "_authToken=***");
	});

	it("removes control characters, ANSI codes and workflow commands, and keeps tabs", () => {
		const kept = keptOf([
			"\u001b]8;;http://x\u0007link\u001b]8;;\u0007\tone\u0000\u0008\u007f\r\n",
			"::add-mask::hidden-thing\n",
			"  ::error file=a.ts::boom\n",
			"##[group]title\n",
			"progress 1\rprogress 2\n",
			"Cache::put is not a command\n",
		]);
		assert.strictEqual(kept, "link\tone\nprogress 1\nprogress 2\nCache::put is not a command");
	});

	it("reads bytes that are not UTF-8, and a character cut between chunks", () => {
		const euro = encode("€");
		assert.strictEqual(keptOf([euro.slice(0, 1), euro.slice(1), new Uint8Array([0xff]), "\n"]), "€\uFFFD");
	});

	it("keeps the last 4096 bytes, cut at a character, wherever in one the cut falls", () => {
		// A 3-byte and a 4-byte character, the cut moved across every offset inside each.
		for (const [character, width] of [
			["\u20ac", 3],
			["\u{1f600}", 4],
		] as const) {
			for (let shift = 0; shift < width; shift += 1) {
				const last = `last line${"!".repeat(shift)}`;
				const kept = keptOf([`${character.repeat(3000)}\n${last}\n`]) as string;
				assert.isAtMost(encode(kept).length, MAX_STEP_OUTPUT_BYTES, `${width}/${shift}`);
				assert.isAtLeast(encode(kept).length, MAX_STEP_OUTPUT_BYTES - width);
				assert.isTrue(kept.endsWith(`\n${last}`));
				assert.notInclude(kept, "\ufffd");
				// The contract takes it.
				new UpdateStep({ step: "install", conclusion: "failure", durationMs: 1, output: kept });
			}
		}
	});

	it("leaves no half of a character where a cut line's head is dropped", () => {
		// The pair sits across the 8,192 characters that are dropped, and what follows redacts to a few.
		const head = `${"x".repeat(8_191)}\u{1f600}tail _authToken=`;
		const kept = keptOf([`p${head}${"q".repeat(16_384 - head.length)}\n`]) as string;
		new UpdateStep({ step: "install", conclusion: "failure", durationMs: 1, output: kept });
		assert.include(kept, "tail _authToken=***");
	});

	it("takes out a GitHub installation token of the longer shape", () => {
		const token = `ghs_123456_${"a".repeat(20)}.${"b-_".repeat(20)}.${"c".repeat(30)}`;
		assert.strictEqual(keptOf([`got ${token} back\n`]), "got *** back");
	});

	it("takes out a known secret in its URL-encoded form", () => {
		const secret = "p@ss word/+=1";
		assert.strictEqual(keptOf([`GET /x?key=${encodeURIComponent(secret)}&y=1\n`], [secret]), "GET /x?key=***&y=1");
	});

	it("takes the longest of two secrets first, so none of the longer one is left", () => {
		assert.strictEqual(keptOf(["has abcdefgh in it\n"], ["abcd", "abcdefgh"]), "has *** in it");
	});

	it("takes out each line of a secret of several lines", () => {
		assert.strictEqual(keptOf(["first-part\nand second-part\n"], ["first-part\nsecond-part\n"]), "***\nand ***");
	});

	it("keeps only the far end of a line too long to hold, so no part of a secret at the cut shows", () => {
		const secret = "Z".repeat(64);
		const output = makeStepOutput([secret]);
		const channel = output.channel();
		channel.write(encode(secret));
		for (let index = 0; index < 4000; index += 1) channel.write(encode("abcdefgh"));
		channel.end();
		const kept = output.text() as string;
		assert.notInclude(kept, "ZZZZ");
		assert.isTrue(kept.endsWith("abcdefgh"));
	});

	it("drops the head of a cut line, which redaction further on could otherwise bring into view", () => {
		// The cut falls inside the secret, and what follows it redacts to a few characters.
		const secret = "Z".repeat(64);
		const tail = ` _authToken=${"q".repeat(16_384 - 32 - " _authToken=".length)}`;
		assert.notInclude(keptOf([`${"a".repeat(100)}${secret}${tail}\n`], [secret]) ?? "", "ZZZZ");
	});

	it("keeps two streams' lines apart", () => {
		const output = makeStepOutput(["two-halves"]);
		const out = output.channel();
		const err = output.channel();
		out.write(encode("two-"));
		err.write(encode("warning\n"));
		out.write(encode("halves\n"));
		assert.strictEqual(output.text(), "warning\n***");
	});

	it("says whether a channel saw the watched text", () => {
		const output = makeStepOutput([]);
		const channel = output.channel(/ERR_X(?![A-Z_])/u);
		channel.write(encode("ERR_X_OTHER\n"));
		assert.isFalse(channel.matched());
		channel.write(encode("Error: ERR_"));
		channel.write(encode("X\n"));
		assert.isTrue(channel.matched());
	});
});

describe("knownSecrets", () => {
	it("gathers the job token, the Turbo token, registry credentials and secret variables", () => {
		const npm = Result.getOrThrow(
			NpmConfig.fromSourcesResult(
				[{ text: "//registry.example/:_authToken=registry-token-1\n" }],
				{},
				{
					npmEnvironment: false,
				},
			),
		);
		const secrets = knownSecrets({
			environment: {
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-1",
				NODE_AUTH_TOKEN: "node-auth-token",
				HOME: "/home/runner",
				EMPTY_TOKEN: "",
			},
			tokens: [Redacted.make("job-token-1")],
			turbo: "turbo-token-1",
			npm,
		});
		for (const expected of ["request-token-1", "node-auth-token", "job-token-1", "turbo-token-1", "registry-token-1"]) {
			assert.include(secrets, expected);
		}
		assert.notInclude(secrets, "/home/runner");
		assert.notInclude(secrets, "");
	});
});

describe("captured", () => {
	it.live("passes output through as it comes and keeps the redacted end of it", () =>
		Effect.gen(function* () {
			const log = stdio();
			const output = makeStepOutput(["hush-hush-1"]);
			const result = yield* captured(bash("echo out hush-hush-1; echo err >&2; exit 3"), output).pipe(
				Effect.provide(log.layer),
			);
			assert.deepStrictEqual(result.status, { _tag: "Exited", code: 3 });
			assert.strictEqual(log.written.stdout, "out hush-hush-1\n");
			assert.strictEqual(log.written.stderr, "err\n");
			assert.include(output.text() as string, "out ***");
			assert.include(output.text() as string, "err");
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("reads what is still coming once the command has exited", () =>
		Effect.gen(function* () {
			const output = makeStepOutput([]);
			yield* captured(bash("(sleep 0.3; echo late) & echo done"), output, { drain: "10 seconds" }).pipe(
				Effect.provide(stdio().layer),
			);
			assert.strictEqual(output.text(), "done\nlate");
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("keeps what a command prints while it is being ended", () =>
		Effect.gen(function* () {
			const output = makeStepOutput([]);
			const log = stdio();
			const step = yield* updateStep(
				{ step: "after", script: "slow", timeoutSeconds: 1, output },
				Effect.as(captured(bash("trap 'echo CLEANUP; exit 1' TERM; echo before; sleep 30 & wait"), output), {
					conclusion: "success" as const,
				}),
			).pipe(Effect.provide(log.layer));
			assert.strictEqual(step.conclusion, "timed_out");
			assert.strictEqual(step.output, "before\nCLEANUP");
			assert.include(log.written.stdout, "CLEANUP");
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("answers for a program that cannot be started", () =>
		Effect.gen(function* () {
			const output = makeStepOutput([]);
			const result = yield* captured(ChildProcess.make("/no/such/program", []), output).pipe(
				Effect.provide(stdio().layer),
			);
			assert.strictEqual(result.status._tag, "CouldNotRun");
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("says which signal ended a command, and concludes it a failure without an exit code", () =>
		Effect.gen(function* () {
			const output = makeStepOutput([]);
			const result = yield* captured(bash("kill -KILL $$"), output).pipe(Effect.provide(stdio().layer));
			assert.deepStrictEqual(stepEndOf(output, result), { conclusion: "failure" });
			assert.strictEqual(output.text(), "ended by SIGKILL");
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	for (const [name, script] of [
		["in the command's process group", "(sleep 30; echo late) & echo done"],
		[
			"that left the group",
			`node -e 'require("child_process").spawn("sleep",["30"],{detached:true,stdio:"inherit"}).unref()'; echo done`,
		],
	] as const) {
		it.live(`does not wait for a stray child ${name} that holds the pipe`, () =>
			Effect.gen(function* () {
				const output = makeStepOutput([]);
				const started = Date.now();
				const result = yield* captured(bash(script), output, { drain: "200 millis" }).pipe(
					Effect.provide(stdio().layer),
				);
				assert.isBelow(Date.now() - started, 10_000);
				assert.deepStrictEqual(result.status, { _tag: "Exited", code: 0 });
				assert.strictEqual(output.text(), "done");
			}).pipe(Effect.provide(NodeServices.layer)),
		);
	}
});

describe("updateStep", () => {
	it.effect("keeps output only for a step that failed", () =>
		Effect.gen(function* () {
			const run = (conclusion: "success" | "failure") => {
				const output = makeStepOutput([]);
				output.line("something was said");
				return updateStep({ step: "install", output }, Effect.succeed({ conclusion, exitCode: 0 }));
			};
			assert.isUndefined((yield* run("success")).output);
			assert.strictEqual((yield* run("failure")).output, "something was said");
		}),
	);

	it.effect("ends a step past its time as timed_out, with what it printed", () =>
		Effect.gen(function* () {
			const output = makeStepOutput([]);
			const fiber = yield* Effect.forkChild(
				updateStep(
					{ step: "after", script: "lint", timeoutSeconds: 60, output },
					Effect.sync(() => output.line("still going")).pipe(Effect.andThen(Effect.never)),
				),
			);
			yield* TestClock.adjust("61 seconds");
			const step = yield* Fiber.join(fiber);
			assert.strictEqual(step.conclusion, "timed_out");
			assert.strictEqual(step.script, "lint");
			assert.strictEqual(step.output, "still going");
			assert.strictEqual(step.durationMs, 60_000);
		}),
	);

	it.effect("stays interrupted when it is interrupted, and makes no failed step of it", () =>
		Effect.gen(function* () {
			const output = makeStepOutput([]);
			const fiber = yield* Effect.forkChild(updateStep({ step: "collect", output }, Effect.never));
			yield* Effect.yieldNow;
			yield* Fiber.interrupt(fiber);
			assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)));
			// The same for a body that ends interrupted by itself.
			assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(updateStep({ step: "collect", output }, Effect.interrupt))));
		}),
	);

	it.effect("turns a defect into a failed step that says why, redacted", () =>
		Effect.gen(function* () {
			const output = makeStepOutput(["very-secret-1"]);
			const step = yield* updateStep({ step: "collect", output }, Effect.die(new Error("broke with very-secret-1")));
			assert.strictEqual(step.conclusion, "failure");
			assert.include(step.output as string, "broke with ***");
			Schema.encodeUnknownSync(UpdateStep)(step);
		}),
	);

	it.effect("kills a running command at the time limit", () =>
		Effect.gen(function* () {
			const output = makeStepOutput([]);
			const log = stdio();
			const layer = Layer.merge(NodeServices.layer, log.layer);
			const step = yield* TestClock.withLive(
				updateStep(
					{ step: "after", script: "slow", timeoutSeconds: 1, output },
					Effect.as(captured(bash("echo begun; sleep 30"), output), { conclusion: "success" as const }),
				).pipe(Effect.provide(layer)),
			);
			assert.strictEqual(step.conclusion, "timed_out");
			assert.strictEqual(step.output, "begun");
		}),
	);
});
