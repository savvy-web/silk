/**
 * Reads scenario directories: `<dir>/<name>/scenario.json` and the `files/` and `files-again/` overlays
 * beside it.
 */
import { Data, Effect, FileSystem } from "effect";
import type { TestRepository } from "./repos.js";
import { RepositoryRefused, SCENARIO_CHANGESET, resolveTestRepository } from "./repos.js";
import type { Scenario } from "./scenario.js";
import { decodeScenario } from "./scenario.js";

/** One file a run's commit adds or replaces, by path relative to the repository root. */
export interface OverlayFile {
	readonly path: string;
	readonly content: string;
	readonly mode: "100644" | "100755";
}

/** The file the runner adds to every run's commit, so no run's files have been seen before. No overlay may have it. */
export const RUN_MARKER = ".silk-scenario-run";

/** A decoded scenario with its resolved repository and overlays. */
export interface LoadedScenario {
	readonly scenario: Scenario;
	readonly repository: TestRepository;
	readonly overlay: ReadonlyArray<OverlayFile>;
	/** What the checks phase's second commit changes; empty when it commits the same tree again. */
	readonly overlayAgain: ReadonlyArray<OverlayFile>;
	readonly directory: string;
}

/** A scenario directory could not be read or decoded. */
export class ScenarioLoadError extends Data.TaggedError("ScenarioLoadError")<{
	readonly scenario: string;
	readonly reason: string;
}> {
	override get message(): string {
		return `ScenarioLoadError: ${this.scenario}: ${this.reason}`;
	}
}

const readOverlay = (
	fs: FileSystem.FileSystem,
	root: string,
	name: string,
): Effect.Effect<ReadonlyArray<OverlayFile>, ScenarioLoadError> =>
	Effect.gen(function* () {
		if (!(yield* fs.exists(root))) return [];
		const entries = yield* fs.readDirectory(root, { recursive: true });
		const files: Array<OverlayFile> = [];
		for (const entry of entries.sort()) {
			const full = `${root}/${entry}`;
			const info = yield* fs.stat(full);
			if (info.type !== "File") continue;
			const content = yield* fs.readFileString(full);
			files.push({ path: entry.split("\\").join("/"), content, mode: (info.mode & 0o111) !== 0 ? "100755" : "100644" });
		}
		return files;
	}).pipe(Effect.mapError((cause) => new ScenarioLoadError({ scenario: name, reason: String(cause) })));

/** Why a push-main scenario cannot run: its commits go to `main`, so only changesets, and only where marked. */
const refusedForMain = (
	repository: TestRepository,
	overlay: ReadonlyArray<OverlayFile>,
	overlayAgain: ReadonlyArray<OverlayFile>,
): string | undefined => {
	if (!repository.mainWrites) return `${repository.fullName} is not marked for commits to main`;
	if (overlay.length === 0 || overlayAgain.length === 0) {
		return "the push-main trigger needs a changeset in files/ and in files-again/";
	}
	for (const [folder, files] of [
		["files", overlay],
		["files-again", overlayAgain],
	] as const) {
		const outside = files.find((file) => !SCENARIO_CHANGESET.test(file.path));
		if (outside !== undefined) return `${folder}/${outside.path} is not a .changeset/scenario-*.md file`;
	}
	return undefined;
};

const hasRunMarker = (overlay: ReadonlyArray<OverlayFile>): boolean =>
	overlay.some((file) => file.path === RUN_MARKER || file.path.startsWith(`${RUN_MARKER}/`));

/** Loads every scenario under `dir`, or only those named in `only`. */
export const loadScenarios = (
	dir: string,
	only?: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<LoadedScenario>, ScenarioLoadError | RepositoryRefused, FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const names = (yield* fs
			.readDirectory(dir)
			.pipe(Effect.mapError((cause) => new ScenarioLoadError({ scenario: dir, reason: String(cause) })))).sort();
		const wanted = only === undefined || only.length === 0 ? names : names.filter((name) => only.includes(name));
		const missing = (only ?? []).filter((name) => !names.includes(name));
		if (missing.length > 0) {
			return yield* new ScenarioLoadError({ scenario: missing.join(", "), reason: "no such scenario" });
		}
		return yield* Effect.forEach(wanted, (name) =>
			Effect.gen(function* () {
				const directory = `${dir}/${name}`;
				const text = yield* fs
					.readFileString(`${directory}/scenario.json`)
					.pipe(Effect.mapError((cause) => new ScenarioLoadError({ scenario: name, reason: String(cause) })));
				const json = yield* Effect.try({
					try: () => JSON.parse(text) as unknown,
					catch: (cause) => new ScenarioLoadError({ scenario: name, reason: String(cause) }),
				});
				const scenario = yield* decodeScenario(json).pipe(
					Effect.mapError((cause) => new ScenarioLoadError({ scenario: name, reason: cause.message })),
				);
				const repository = yield* resolveTestRepository(scenario.repo);
				const overlay = yield* readOverlay(fs, `${directory}/files`, name);
				const overlayAgain = yield* readOverlay(fs, `${directory}/files-again`, name);
				const marked = hasRunMarker(overlay) ? "files" : hasRunMarker(overlayAgain) ? "files-again" : undefined;
				if (marked !== undefined) {
					return yield* new ScenarioLoadError({
						scenario: name,
						reason: `${marked}/${RUN_MARKER} is the runner's own file`,
					});
				}
				const checks = scenario.phases.checks;
				if (scenario.trigger._tag === "push-main") {
					const reason = refusedForMain(repository, overlay, overlayAgain);
					if (reason !== undefined) return yield* new ScenarioLoadError({ scenario: name, reason });
				} else if (overlayAgain.length > 0 && (checks._tag !== "active" || checks.again === undefined)) {
					return yield* new ScenarioLoadError({
						scenario: name,
						reason: "files-again/ needs a checks phase with again, or nothing would push it",
					});
				}
				return { scenario, repository, overlay, overlayAgain, directory };
			}),
		);
	});

export { RepositoryRefused };
