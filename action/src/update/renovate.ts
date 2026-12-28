/**
 * Silk's managed files brought up to the Silk the update installed (`@savvy-web/sdk/renovate`).
 *
 * @remarks
 * **The repository is read again**, so that the Silk and the catalog's Biome are the ones the install left: the
 * caller provides workspace services built after it. The catalog's Biome wins over the version the operation names.
 *
 * A file that could not be used makes the step a failure and is named in its output; the others are still handled.
 *
 * @module update/renovate
 */

import type { WorkspaceCatalogs, WorkspaceDiscovery } from "@effected/workspaces";
import type { UpdateReport, UpdateStep } from "@savvy-web/sdk/plan";
import { UpdateRenovatedFile } from "@savvy-web/sdk/plan";
import { renovate } from "@savvy-web/sdk/renovate";
import type { FileSystem } from "effect";
import { Effect, Path } from "effect";
import { makeStepOutput, updateStep } from "../steps/step-output.js";
import { readInventory } from "./inventory.js";
import { cutList, reportText } from "./text.js";

/** The contract's bounds of `renovation`. */
const MAX_FILES = 100;
const MAX_PATH_LENGTH = 256;
const MAX_REASON_LENGTH = 200;

type State = UpdateRenovatedFile["state"];

/** One file as `renovate` answers it. */
interface Outcome {
	readonly _tag: "Created" | "Replaced" | "Updated" | "Unchanged" | "Kept" | "Skipped" | "Failed";
	readonly path: string;
}

/** What a report that cannot hold every file keeps first. */
const ORDER: ReadonlyArray<State> = ["failed", "created", "replaced", "updated", "kept", "skipped", "unchanged"];

/** The files as the report lists them: as `renovate` answered them, unless there are more than it holds. */
export const renovatedFiles = (outcomes: ReadonlyArray<Outcome>): ReadonlyArray<UpdateRenovatedFile> => {
	const files = outcomes.map(
		(outcome) =>
			new UpdateRenovatedFile({
				path: reportText(outcome.path, MAX_PATH_LENGTH),
				state: outcome._tag.toLowerCase() as Lowercase<Outcome["_tag"]>,
			}),
	);
	if (files.length <= MAX_FILES) return files;
	return cutList(
		[...files].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state)),
		MAX_FILES,
	).kept;
};

/** The renovation once it ended: nothing of it when the repository could not be read. */
export interface RenovateResult {
	readonly step: UpdateStep;
	readonly renovation?: NonNullable<UpdateReport["renovation"]>;
}

/** Renovates Silk's managed files. Never fails. */
export const runRenovate = (params: {
	/** The repository's root. */
	readonly root: string;
	/** `owner/name`. */
	readonly repository: string;
	/** The operation's Biome, used where the catalog names none. */
	readonly biome?: string | undefined;
	/** The action's whole environment, for the repository's npm settings. */
	readonly env: Readonly<Record<string, string>>;
	readonly platform: NodeJS.Platform;
	readonly secrets: ReadonlyArray<string>;
	readonly timeoutSeconds?: number | undefined;
}): Effect.Effect<RenovateResult, never, FileSystem.FileSystem | Path.Path | WorkspaceDiscovery | WorkspaceCatalogs> =>
	Effect.gen(function* () {
		const output = makeStepOutput(params.secrets);
		let renovation: RenovateResult["renovation"];
		const body = Effect.gen(function* () {
			const path = yield* Path.Path;
			const inventory = yield* readInventory(params.root, { env: params.env, platform: params.platform });
			const answer = yield* renovate({
				root: params.root,
				repository: params.repository,
				packageRoots: [
					...new Set([
						params.root,
						...inventory.manifests.map((manifest) => path.join(params.root, path.dirname(manifest.file))),
					]),
				],
				biomeVersion: inventory.catalogBiome ?? params.biome ?? null,
				silkVersion: inventory.silkVersion ?? null,
			});
			if (answer._tag === "Skipped") {
				yield* Effect.log(`Silk's files are not renovated: ${answer.reason}`);
				renovation = { skipped: reportText(answer.reason, MAX_REASON_LENGTH) };
				return { conclusion: "skipped" as const };
			}
			renovation = { files: renovatedFiles(answer.files) };
			let failed = false;
			for (const file of answer.files) {
				yield* Effect.log(`${file._tag}: ${file.path}`);
				if (file._tag !== "Failed") continue;
				failed = true;
				output.line(`${file.path}: ${file.reason}`);
			}
			return { conclusion: failed ? ("failure" as const) : ("success" as const) };
		});
		const step = yield* updateStep({ step: "renovate", output, timeoutSeconds: params.timeoutSeconds }, body);
		return { step, ...(renovation === undefined ? {} : { renovation }) };
	});
