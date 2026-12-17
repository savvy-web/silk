/**
 * The `scenarios` commands: `list` names every scenario, `run` drives them and reports.
 */
import { fileURLToPath } from "node:url";
import { Console, Data, Effect, FileSystem, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ScenarioHost } from "./host.js";
import { loadScenarios } from "./load.js";
import { renderMarkdown } from "./report.js";
import { runScenarios } from "./run.js";

/** Where the committed scenarios live. */
export const SCENARIOS_DIR = fileURLToPath(new URL("../scenarios", import.meta.url));

/** A run finished with at least one failed scenario; the process exits non-zero. */
export class ScenariosFailed extends Data.TaggedError("ScenariosFailed")<{ readonly failed: number }> {
	override get message(): string {
		return `${this.failed} scenario(s) failed`;
	}
}

const list = Command.make("list", {}, () =>
	Effect.gen(function* () {
		for (const loaded of yield* loadScenarios(SCENARIOS_DIR)) {
			yield* Console.log(`${loaded.scenario.name}\t${loaded.repository.fullName}`);
		}
	}),
);

const run = Command.make(
	"run",
	{
		names: Argument.String("names").pipe(Argument.variadic()),
		report: Flag.String("report").pipe(Flag.optional),
	},
	({ names, report }) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const scenarios = yield* loadScenarios(SCENARIOS_DIR, names);
			const runId = process.env.GITHUB_RUN_ID ?? String(Date.now());
			const result = yield* runScenarios(scenarios, runId).pipe(Effect.provide(ScenarioHost.layerLive));
			const markdown = renderMarkdown(result);
			yield* Console.log(markdown);
			if (Option.isSome(report)) yield* fs.writeFileString(report.value, `${JSON.stringify(result, null, 2)}\n`);
			const summary = process.env.GITHUB_STEP_SUMMARY;
			if (summary !== undefined && summary !== "") yield* fs.writeFileString(summary, markdown, { flag: "a" });
			if (result.failed > 0) return yield* new ScenariosFailed({ failed: result.failed });
		}),
);

/** The root command. */
export const scenariosCommand = Command.make("scenarios").pipe(Command.withSubcommands([list, run]));
