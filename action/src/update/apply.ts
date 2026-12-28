/**
 * Writes a resolution into the repository: the manifests through `PackageJsonFile.modify`, the config dependencies
 * through `PnpmWorkspaceFile`.
 *
 * @remarks
 * Both edit the text in place, so comments, key order, indentation and the final newline stay; a file with nothing
 * to change is not opened. A file is rewritten whole, never created.
 *
 * @module update/apply
 */

import type { PackageFieldEdit } from "@effected/package-json";
import { PackageJsonFile } from "@effected/package-json";
import { PnpmWorkspaceFile } from "@effected/pnpm";
import { Data, Effect, FileSystem, Path, Predicate } from "effect";
import { formatUpdateWriteFailed } from "../format.js";
import type { Resolution } from "./resolve.js";

/** A file that could not be written. What was written before it stays written. */
export class ApplyError extends Data.TaggedError("ApplyError")<{
	readonly file: string;
	readonly message: string;
}> {}

const WORKSPACE_FILE = "pnpm-workspace.yaml";

const writeConfigDependencies = (root: string, values: ReadonlyArray<readonly [name: string, value: string]>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const file = path.join(root, WORKSPACE_FILE);
		const workspace = yield* PnpmWorkspaceFile.parse(yield* fs.readFileString(file));
		const current = workspace.value.configDependencies;
		yield* fs.writeFileString(
			file,
			yield* Effect.fromResult(
				workspace.writeResult({
					...workspace.value,
					configDependencies: {
						...(Predicate.isObject(current) ? current : {}),
						...Object.fromEntries(values),
					},
				}),
			),
		);
	});

/**
 * Write every edit of `resolution` under `root`.
 *
 * @param onWritten - Told of each file once it is written, so that a caller can name them when a later one stops.
 * @returns The files that changed, relative to `root`, sorted.
 */
export const apply = (
	root: string,
	resolution: Resolution,
	onWritten: (file: string) => void = () => {},
): Effect.Effect<ReadonlyArray<string>, ApplyError, FileSystem.FileSystem | Path.Path | PackageJsonFile> =>
	Effect.gen(function* () {
		const manifests = new Map<string, Array<PackageFieldEdit>>();
		const configDependencies: Array<readonly [string, string]> = [];
		for (const edit of resolution.edits) {
			if (edit._tag === "ConfigDependency") {
				configDependencies.push([edit.name, edit.value]);
			} else {
				const edits = manifests.get(edit.file) ?? [];
				edits.push({ path: edit.path, value: edit.value });
				manifests.set(edit.file, edits);
			}
		}

		const failed = (file: string) => (cause: { readonly message: string }) =>
			new ApplyError({ file, message: formatUpdateWriteFailed(file, cause.message) });
		const path = yield* Path.Path;
		const packageJson = yield* PackageJsonFile;
		const changed: Array<string> = [];
		for (const [file, edits] of manifests) {
			yield* packageJson.modify(path.join(root, file), edits).pipe(Effect.mapError(failed(file)));
			changed.push(file);
			onWritten(file);
		}
		if (configDependencies.length > 0) {
			yield* writeConfigDependencies(root, configDependencies).pipe(Effect.mapError(failed(WORKSPACE_FILE)));
			changed.push(WORKSPACE_FILE);
			onWritten(WORKSPACE_FILE);
		}
		return changed.sort();
	});
