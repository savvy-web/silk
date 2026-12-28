/**
 * The Biome version a repository runs, as its workspace catalogs give it.
 *
 * @packageDocumentation
 */

import type { CatalogAssemblyError } from "@effected/npm";
import { WorkspaceCatalogs } from "@effected/workspaces";
import { exactBiomeVersion } from "@savvy-web/sdk/renovate";
import { Effect } from "effect";
import { FailureLine } from "./failure-line.js";

const BIOME = "@biomejs/biome";

/** The version to write into each Biome `$schema`, or why none is written. */
export interface CatalogBiomeVersion {
	/** A bare release, or `null` to leave every `$schema` alone. */
	readonly version: string | null;
	/** What to tell a person when a catalog is there and gives no usable version; `null` when there is nothing to say. */
	readonly problem: string | null;
}

const none: CatalogBiomeVersion = { version: null, problem: null };

const unusable = (problem: string): CatalogBiomeVersion => ({ version: null, problem });

/** One catalog's entry: the text as written, and the release it names, if it names one. */
interface Entry {
	readonly catalog: string;
	readonly written: string;
	readonly exact: string | null;
}

const listed = (entries: ReadonlyArray<Entry>): string =>
	entries.map(({ catalog, written }) => `${catalog}: ${written}`).join(", ");

/** The default catalog's exact version; else the one every exact entry agrees on; else why there is none. */
const choose = (entries: ReadonlyArray<Entry>): CatalogBiomeVersion => {
	const [first] = entries;
	if (first === undefined) return none;
	const byDefault = entries.find(({ catalog }) => catalog === "default");
	const exact = entries.flatMap((entry) => (entry.exact === null ? [] : [entry.exact]));
	const [agreed] = exact;
	const version = byDefault?.exact ?? (exact.every((other) => other === agreed) ? agreed : undefined);
	if (version !== undefined) return { version, problem: null };
	if (exact.length > 0) {
		const byDefaultNone =
			byDefault === undefined ? "there is no default catalog entry" : "the default catalog names no exact version";
		return unusable(`the catalogs disagree on ${BIOME} (${listed(entries)}) and ${byDefaultNone}`);
	}
	return unusable(
		entries.length === 1
			? `the catalog gives ${BIOME} "${first.written}", which is not one exact version`
			: `no catalog gives ${BIOME} one exact version (${listed(entries)})`,
	);
};

/**
 * Why the catalogs could not be read. A config dependency's failure is said in a person's words; the kit's own message
 * names its internals.
 */
const unreadable = (error: CatalogAssemblyError): string => {
	if (error.source !== "hooks") return `the workspace catalogs could not be read: ${FailureLine.describe(error)}`;
	return error.reason === "notInstalled"
		? `the config dependency ${error.path} is not installed (run "pnpm install")`
		: `the config dependency ${error.path} could not be loaded`;
};

/**
 * Read `@biomejs/biome` from the workspace's catalogs.
 *
 * @remarks
 * Every catalog is read, the ones a config dependency serves included. A range is no version: the default catalog's
 * exact entry decides, else the one version all exact entries agree on. A directory with no workspace, or a workspace
 * whose catalogs do not name Biome, says nothing.
 */
export const catalogBiomeVersion: Effect.Effect<CatalogBiomeVersion, never, WorkspaceCatalogs> = Effect.gen(
	function* () {
		const { entries } = yield* (yield* WorkspaceCatalogs).set();
		return choose(
			Object.entries(entries).flatMap(([catalog, dependencies]) => {
				const written = Object.hasOwn(dependencies, BIOME) ? dependencies[BIOME] : undefined;
				return written === undefined ? [] : [{ catalog, written, exact: exactBiomeVersion(written) }];
			}),
		);
	},
).pipe(
	Effect.catchTag("WorkspaceRootNotFoundError", () => Effect.succeed(none)),
	Effect.catchTag("CatalogAssemblyError", (error) => Effect.succeed(unusable(unreadable(error)))),
	Effect.catch((error) =>
		Effect.succeed(unusable(`the workspace catalogs could not be read: ${FailureLine.describe(error)}`)),
	),
);
