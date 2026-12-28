/**
 * What a step of an update printed: passed to the log as it comes, its end kept for the report.
 *
 * @remarks
 * This is the one place command output is read, and only for an `update`: an operation of kind `run` inherits the
 * action's descriptors (`operations/run.ts`). A step's output is piped, each chunk written to the action's own stdout
 * or stderr as it arrives (a workflow command a tool prints still takes effect there), and the last
 * `MAX_STEP_OUTPUT_BYTES` of it kept, cleaned and redacted.
 *
 * **Line by line, per stream.** A secret or an escape sequence split between two chunks is whole again once its line
 * is, and a line of one stream never lands in the middle of the other's. A line longer than {@link LINE_LIMIT} keeps
 * its far end only, and the first {@link CUT_MARGIN} characters of what is kept are dropped too, so that the part of a
 * secret left at the cut is never shown. Memory is bounded by those two figures, a chunk and the kept text.
 *
 * **Redaction is best effort**: the values the action holds ({@link knownSecrets}), registry and GitHub tokens,
 * `_authToken=` lines, authorization headers and credentials in URLs. A value a tool encodes some other way gets
 * through.
 *
 * **A command that is ended** (a time limit, a cancellation) is signalled while its output is still read, so that what
 * it prints on the way out is passed through and kept.
 *
 * **A stray process that holds the pipe** does not hold the step. The step ends when the command exits; its output is
 * then read for at most {@link DRAIN}, after which the scope closes, which ends the command's process group and
 * destroys the pipes (a process that left the group is left running, as `operations/run.ts` leaves it).
 *
 * @module steps/step-output
 */

import type { NpmConfig } from "@effected/npm";
import type { OperationConclusion } from "@savvy-web/sdk/plan";
import { MAX_STEP_OUTPUT_BYTES, UpdateStep } from "@savvy-web/sdk/plan";
import { Cause, Duration, Effect, Fiber, Option, Redacted, Stdio, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** The most characters of one line that are held. */
const LINE_LIMIT = 16_384;

/** How many characters are dropped from the front of a line that was cut. */
const CUT_MARGIN = 8_192;

/** How long the output of a command that exited is still read. */
const DRAIN = Duration.seconds(5);

/** The shortest value taken for a secret, so that an empty or a trivial variable blanks nothing. */
const SHORTEST_SECRET = 4;

/** The shortest value of a variable named like a secret that is taken for one. */
const SHORTEST_VARIABLE = 8;

const SECRET_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|_AUTH|_KEY)$/i;

// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are what is removed.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[ -/]*[0-~])/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: every control character but tab is removed.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;
const LONE_SURROGATE = /[\ud800-\udfff]/gu;
const WORKFLOW_COMMAND = /^\s*::[A-Za-z][\w-]*(?: .*?)?::|##\[[A-Za-z-]+[^\]]*\]/;

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/(_authToken|_auth|_password)(["']?\s*[=:]\s*["']?)[^\s"']+/g, "$1$2***"],
	[/(authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s"',*]+/gi, "$1***"],
	[/(\bbearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, "$1***"],
	// An installation token may carry its installation and a signed token after the prefix, so `ghs_` takes dots too.
	[/\b(?:npm_[A-Za-z0-9]{36,}|ghs_[\w.-]{36,}|gh[pour]_[A-Za-z0-9]{36,}|github_pat_\w{40,})/g, "***"],
	[/(:\/\/)[^\s/?#"'<>]*@/g, "$1***@"],
];

/** The secret values the action holds. */
export const knownSecrets = (held: {
	/** The action's whole environment: the runner's request tokens and every variable named like a secret. */
	readonly environment: Readonly<Record<string, string>>;
	/** The job's token, and any other the action was given. */
	readonly tokens?: ReadonlyArray<Redacted.Redacted<string>>;
	/** The plan's Turbo access token. */
	readonly turbo?: string;
	/** The repository's npm settings, for the registry credentials. */
	readonly npm?: NpmConfig;
}): ReadonlyArray<string> => {
	const found = new Set<string>([
		...(held.tokens ?? []).map((token) => Redacted.value(token)),
		...Object.values(held.npm?.secrets ?? {}).map((secret) => Redacted.value(secret)),
		...(held.turbo === undefined ? [] : [held.turbo]),
	]);
	for (const [name, value] of Object.entries(held.environment)) {
		if (SECRET_NAME.test(name) && value.length >= SHORTEST_VARIABLE) found.add(value);
	}
	return [...found].filter((value) => value.length >= SHORTEST_SECRET);
};

/** One stream's way into a {@link StepOutput}. */
export interface OutputChannel {
	readonly write: (bytes: Uint8Array) => void;
	/** The last line, which had no newline, is taken in. */
	readonly end: () => void;
	/** Whether a line of this channel matched what it watches for. */
	readonly matched: () => boolean;
}

/** The kept end of what one step printed. */
export interface StepOutput {
	/** A way in for one stream; `watch` is looked for in every line of it, once cleaned. */
	readonly channel: (watch?: RegExp) => OutputChannel;
	/** Words of the action's own about the step, cleaned and redacted like the rest. */
	readonly line: (text: string) => void;
	/**
	 * At most `MAX_STEP_OUTPUT_BYTES` of UTF-8, or nothing when nothing was said. A channel's last line is in it once
	 * the channel ended.
	 */
	readonly text: () => string | undefined;
}

const encoder = new TextEncoder();

/** An empty {@link StepOutput} that takes `secrets` out of every line. */
export const makeStepOutput = (secrets: ReadonlyArray<string>): StepOutput => {
	// The longest first, so that a value holding another is taken out whole.
	const values = secrets
		.flatMap((secret) => secret.split("\n"))
		.map((value) => value.trim())
		.filter((value) => value.length >= SHORTEST_SECRET)
		// As it stands, and as a query string carries it.
		.flatMap((value) => [value, encodeURIComponent(value.replace(LONE_SURROGATE, "\ufffd"))])
		.sort((a, b) => b.length - a.length);
	const lines: Array<{ readonly text: string; readonly bytes: number }> = [];
	let total = 0;

	/** A line as it may be kept, or `undefined` when nothing of it is. */
	const clean = (raw: string, cut: boolean): string | undefined => {
		const long = cut || raw.length > LINE_LIMIT;
		let line = (long ? raw.slice(-LINE_LIMIT) : raw).replace(ANSI, "").replace(CONTROL, "");
		for (const value of values) line = line.replaceAll(value, "***");
		for (const [pattern, replacement] of PATTERNS) line = line.replace(pattern, replacement);
		if (long) line = line.slice(CUT_MARGIN);
		// After the cuts, either of which can leave half a character.
		line = line.replace(LONE_SURROGATE, "\ufffd");
		return line.trim() === "" || WORKFLOW_COMMAND.test(line) ? undefined : line;
	};

	const keep = (line: string) => {
		const bytes = encoder.encode(line).length + 1;
		lines.push({ text: line, bytes });
		total += bytes;
		while (lines.length > 1 && total - (lines[0]?.bytes ?? 0) > MAX_STEP_OUTPUT_BYTES) {
			total -= lines.shift()?.bytes ?? 0;
		}
	};

	const channel = (watch?: RegExp): OutputChannel => {
		const decoder = new TextDecoder();
		let pending = "";
		let cut = false;
		let matched = false;
		const emit = (raw: string) => {
			const line = clean(raw, cut);
			cut = false;
			if (line === undefined) return;
			if (watch?.test(line) === true) matched = true;
			keep(line);
		};
		return {
			write: (bytes) => {
				// A carriage return ends a line too: progress is written over itself with it.
				const parts = (pending + decoder.decode(bytes, { stream: true })).split(/\r\n|\r|\n/);
				pending = parts.pop() ?? "";
				for (const part of parts) emit(part);
				if (pending.length > 2 * LINE_LIMIT) {
					pending = pending.slice(-LINE_LIMIT);
					cut = true;
				}
			},
			end: () => {
				pending += decoder.decode();
				emit(pending);
				pending = "";
			},
			matched: () => matched,
		};
	};

	return {
		channel,
		line: (text) => {
			for (const part of text.split("\n")) {
				const line = clean(part, false);
				if (line !== undefined) keep(line);
			}
		},
		text: () => {
			const all = lines.map((line) => line.text).join("\n");
			if (all === "") return undefined;
			const bytes = encoder.encode(all);
			if (bytes.length <= MAX_STEP_OUTPUT_BYTES) return all;
			let start = bytes.length - MAX_STEP_OUTPUT_BYTES;
			// Not inside a character: a continuation byte of UTF-8 is 10xxxxxx.
			while (((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
			return new TextDecoder().decode(bytes.subarray(start));
		},
	};
};

/** How a captured command ended. */
export type CapturedStatus =
	| { readonly _tag: "Exited"; readonly code: number }
	| { readonly _tag: "Signaled"; readonly signal: string }
	| { readonly _tag: "CouldNotRun"; readonly reason: string };

/** A captured command once it ended. */
export interface Captured {
	readonly status: CapturedStatus;
	/** Whether a line of either stream matched `watch`. */
	readonly matched: boolean;
}

/**
 * Runs `command` with its output passed through to the log and kept in `output`.
 *
 * @remarks
 * Never fails. The command's own options stand but for stdout and stderr, which are piped. Interrupting this closes
 * the scope, which ends the command's process group as an inherited one's is ended.
 */
export const captured = (
	command: ChildProcess.StandardCommand,
	output: StepOutput,
	options: { readonly watch?: RegExp; readonly drain?: Duration.Input } = {},
): Effect.Effect<Captured, never, ChildProcessSpawner.ChildProcessSpawner | Stdio.Stdio> =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const stdio = yield* Stdio.Stdio;
		const out = output.channel(options.watch);
		const err = output.channel(options.watch);
		const status: CapturedStatus = yield* Effect.scoped(
			Effect.gen(function* () {
				const handle = yield* spawner.spawn(
					ChildProcess.make(command.command, command.args, { ...command.options, stdout: "pipe", stderr: "pipe" }),
				);
				const readers = yield* Effect.forEach(
					[
						[handle.stdout, out, stdio.stdout()],
						[handle.stderr, err, stdio.stderr()],
					] as const,
					([stream, channel, sink]) =>
						stream.pipe(
							Stream.tap((bytes) => Effect.sync(() => channel.write(bytes))),
							Stream.run(sink),
							Effect.ignore,
							Effect.forkScoped,
						),
				);
				const drained = Effect.timeoutOption(Fiber.joinAll(readers), options.drain ?? DRAIN);
				const exit = yield* handle.exitStatus.pipe(
					// Signalled here rather than by the scope's close, which would end the readers first.
					Effect.onInterrupt(() =>
						handle
							.kill({ forceKillAfter: command.options.forceKillAfter ?? DRAIN })
							.pipe(Effect.ignore, Effect.andThen(drained)),
					),
				);
				yield* drained;
				return exit._tag === "Signaled"
					? ({ _tag: "Signaled", signal: exit.signal } as const)
					: ({ _tag: "Exited", code: exit.code } as const);
			}),
		).pipe(
			Effect.catch((error) => Effect.succeed({ _tag: "CouldNotRun", reason: error.message } as const)),
			Effect.ensuring(
				Effect.sync(() => {
					out.end();
					err.end();
				}),
			),
		);
		return { status, matched: out.matched() || err.matched() };
	});

/** How the body of a step ended. */
export interface StepEnd {
	readonly conclusion: OperationConclusion;
	readonly exitCode?: number;
}

/** How a step whose command ended this way concludes; what has no exit code is said in the step's output. */
export const stepEndOf = (output: StepOutput, { status }: Captured): StepEnd => {
	if (status._tag === "Exited") {
		return { conclusion: status.code === 0 ? "success" : "failure", exitCode: status.code };
	}
	output.line(status._tag === "Signaled" ? `ended by ${status.signal}` : `could not run: ${status.reason}`);
	return { conclusion: "failure" };
};

/** What a step is, for its report. */
export interface StepName {
	readonly step: UpdateStep["step"];
	/** The script of an `after` step. */
	readonly script?: string;
}

/** A step that did not run. */
export const skippedStep = (name: StepName): UpdateStep =>
	new UpdateStep({ ...name, conclusion: "skipped", durationMs: 0 });

/**
 * Runs the body of a step and answers it as the report has it.
 *
 * @remarks
 * Never fails: a failure or a defect of the body is a failed step that says why in its output. A step past
 * `timeoutSeconds` is interrupted, which ends what it spawned, and concludes `timed_out`. Only a failed or timed out
 * step carries output.
 */
export const updateStep = <E, R>(
	params: StepName & { readonly timeoutSeconds?: number | undefined; readonly output: StepOutput },
	body: Effect.Effect<StepEnd, E, R>,
): Effect.Effect<UpdateStep, never, R> =>
	Effect.gen(function* () {
		const { output, timeoutSeconds, step, script } = params;
		const bounded: Effect.Effect<StepEnd, E, R> =
			timeoutSeconds === undefined
				? body
				: Effect.map(
						Effect.timeoutOption(body, Duration.seconds(timeoutSeconds)),
						Option.getOrElse((): StepEnd => ({ conclusion: "timed_out" })),
					);
		const [duration, ended] = yield* Effect.timed(
			bounded.pipe(
				Effect.catchCause((cause) => {
					if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
					const error = Cause.squash(cause);
					const message = error instanceof Error ? error.message : String(error);
					output.line(message);
					// The step's words only, redacted: the cause itself may hold what a command printed.
					return Effect.as(Effect.logError(`Update step ${script ?? step} failed: ${output.text() ?? ""}`), {
						conclusion: "failure",
					} satisfies StepEnd);
				}),
			),
		);
		const failed = ended.conclusion === "failure" || ended.conclusion === "timed_out";
		const text = failed ? output.text() : undefined;
		return new UpdateStep({
			step,
			...(script === undefined ? {} : { script }),
			...ended,
			durationMs: Math.round(Duration.toMillis(duration)),
			...(text === undefined ? {} : { output: text }),
		});
	});
