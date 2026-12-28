/**
 * Init command - bootstrap commitlint configuration.
 *
 * @internal
 */
import { COMMIT_MSG_HOOK_PATH, initCommitlint } from "@savvy-web/sdk/renovate";
import type { FileSystem } from "effect";
import { Effect, Path } from "effect";
import type { CommandError } from "../../internal/command-error.js";
import type { FailedOutcome } from "../../internal/managed-files.js";
import { absoluteConfigError, failOnUnhandled, makeExecutable, sectionsLine } from "../../internal/managed-files.js";
import type { ReportEnv } from "../../internal/report.js";
import { Report } from "../../internal/report.js";

/**
 * Run the full init pipeline.
 *
 * Exported so Task B5's unified `savvy init` orchestrator can invoke the
 * commitlint init step directly without going through the CLI command layer.
 *
 * @remarks
 * `@savvy-web/sdk/renovate` writes the files; this prints what it did and makes
 * the hooks executable. A file it could not handle does not stop the others:
 * the step fails afterwards, naming each.
 *
 * @param opts - The same options the CLI command receives
 * @returns An Effect that performs initialization
 *
 * @internal
 */
export function runCommitInit(opts: {
	force: boolean;
	config: string;
}): Effect.Effect<void, CommandError, FileSystem.FileSystem | Path.Path | ReportEnv> {
	const { force, config } = opts;
	return Effect.gen(function* () {
		if (config.startsWith("/")) {
			return yield* Effect.fail(absoluteConfigError(config));
		}

		yield* Report.print([Report.heading("commitlint")]);

		const root = (yield* Path.Path).resolve(".");
		const outcomes = yield* initCommitlint(
			{ root, repository: null, packageRoots: [], biomeVersion: null },
			{ force, config },
		);

		const failed: Array<FailedOutcome> = [];
		for (const outcome of outcomes) {
			if (outcome._tag === "Failed") {
				failed.push(outcome);
			} else if ("sections" in outcome) {
				yield* makeExecutable(root, outcome.path);
				yield* Report.print([
					Report.ok(outcome.path === COMMIT_MSG_HOOK_PATH ? sectionsLine(outcome, force) : `Synced ${outcome.path}`),
				]);
			} else if (outcome.kind === "config") {
				yield* Report.print([
					outcome._tag === "Kept" ? Report.warn(`${config} ${outcome.reason}`) : Report.ok(`Created ${config}`),
				]);
			}
		}
		yield* failOnUnhandled("commitlint", failed);

		yield* Report.print([Report.line(""), Report.ok("Install @commitlint/cli if it is not already installed")]);
	});
}
