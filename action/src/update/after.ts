/**
 * The scripts an update runs when it is done: the operation's `after`, each `pnpm run <name>`, each its own step.
 *
 * @remarks
 * A failed script does not stop the next. A name the root `package.json` has no script for fails its step and says
 * so, rather than leaving pnpm to run whatever else it takes the name for. The scripts get the environment the
 * update's install got.
 *
 * @module update/after
 */

import { PackageJsonFormat } from "@effected/package-json";
import type { UpdateStep } from "@savvy-web/sdk/plan";
import type { Stdio } from "effect";
import { Effect, FileSystem, Path, Predicate } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { ChildProcess } from "effect/process";
import type { StepEnd } from "../steps/step-output.js";
import { captured, makeStepOutput, stepEndOf, updateStep } from "../steps/step-output.js";
import type { Toolchain } from "./toolchain.js";
import { pnpmChild, pnpmCommand } from "./toolchain.js";

/** Runs the scripts in order. Never fails. */
export const runAfter = (params: {
	readonly scripts: ReadonlyArray<string>;
	/** The repository's root, whose `package.json` holds the scripts. */
	readonly root: string;
	/** What the install answered. */
	readonly toolchain: Toolchain;
	readonly platform: NodeJS.Platform;
	/** The runner's temp directory. */
	readonly tempDirectory: string;
	/** The action's whole environment. */
	readonly environment: Readonly<Record<string, string>>;
	/** What `setup` and the plan add to a command's environment. */
	readonly variables: Readonly<Record<string, string>>;
	/** The store directory, when the store is cached. */
	readonly store?: string | undefined;
	readonly secrets: ReadonlyArray<string>;
	readonly timeoutSeconds?: number | undefined;
}): Effect.Effect<
	ReadonlyArray<UpdateStep>,
	never,
	FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Stdio.Stdio
> =>
	Effect.forEach(params.scripts, (script) => {
		const output = makeStepOutput(params.secrets);
		const body = Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const manifest = yield* PackageJsonFormat.parseObject(
				yield* fs.readFileString(path.join(params.root, "package.json")),
			);
			const scripts = manifest.scripts;
			if (!Predicate.isObject(scripts) || !Object.hasOwn(scripts, script)) {
				const message = `package.json has no script "${script}"`;
				yield* Effect.logError(message);
				output.line(message);
				return { conclusion: "failure" } satisfies StepEnd;
			}
			const options = yield* pnpmChild(params);
			yield* Effect.log(`$ pnpm run ${script}`);
			const command = ChildProcess.make(pnpmCommand(params.toolchain), ["run", script], options);
			return stepEndOf(output, yield* captured(command, output));
		});
		return updateStep({ step: "after", script, output, timeoutSeconds: params.timeoutSeconds }, Effect.scoped(body));
	});
