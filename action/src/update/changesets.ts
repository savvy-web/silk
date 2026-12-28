/**
 * The dependency changesets of an update: the engine's `DepsRegen`, from the checked-out commit to the work tree.
 *
 * @remarks
 * Only where `.changeset/` exists. **`from` is the checked-out commit**, so no merge base is looked for and a
 * depth-1 checkout is enough: the commit's own tree is all that is read of history.
 *
 * The catalogs the config dependencies add are replayed from what is installed (and, at the old commit, fetched). An
 * error that means the new ones are not on disk, as after an install that failed early, fails the step and says so.
 *
 * @module update/changesets
 */

import type { UpdateStep } from "@savvy-web/sdk/plan";
import { Changesets } from "@savvy-web/silk-engine";
import { Effect, FileSystem, Path } from "effect";
import { makeStepOutput, skippedStep, updateStep } from "../steps/step-output.js";

/**
 * The live `DepsRegen` for `root`. Build one after the install, so that it reads what the install left.
 *
 * @param pnpm - The pnpm a config dependency is fetched with, and the variables laid over the action's for it.
 */
export const changesetsLayer = (
	root: string,
	pnpm?: { readonly command: string; readonly env: Readonly<Record<string, string>> },
) => Changesets.makeDepsRegenDefault({ cwd: root, ...(pnpm === undefined ? {} : { pnpm }) });

/** What the step says of a failure that means the catalogs could not be put together. */
const CATALOGS_MISSING =
	"The catalogs of the config dependencies are not on disk, so the dependency changesets cannot be written.";

/** Writes the dependency changesets. Never fails. */
export const runChangesets = (params: {
	readonly root: string;
	/** The checked-out commit. */
	readonly from: string;
	readonly secrets: ReadonlyArray<string>;
	readonly timeoutSeconds?: number | undefined;
}): Effect.Effect<UpdateStep, never, Changesets.DepsRegen | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const present = yield* fs.exists(path.join(params.root, ".changeset")).pipe(Effect.orElseSucceed(() => false));
		if (!present) return skippedStep({ step: "changesets" });

		const output = makeStepOutput(params.secrets);
		const body = Effect.gen(function* () {
			const regen = yield* Changesets.DepsRegen;
			const result = yield* regen.execute(yield* regen.plan({ cwd: params.root, from: params.from }));
			for (const file of result.deleted) yield* Effect.log(`Removed ${file}`);
			for (const file of result.written) yield* Effect.log(`Wrote ${file}`);
			return { conclusion: "success" as const };
		}).pipe(
			Effect.tapError((error) =>
				Effect.sync(() => {
					if (error._tag === "CatalogAssemblyError" || error._tag === "HookReplayError") {
						output.line(CATALOGS_MISSING);
					}
				}),
			),
		);
		return yield* updateStep({ step: "changesets", output, timeoutSeconds: params.timeoutSeconds }, body);
	});
