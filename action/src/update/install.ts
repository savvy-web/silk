/**
 * The install of an update: the lockfile remade from the manifests the update wrote.
 *
 * @remarks
 * **`pnpm pm clean --lockfile`, then `pnpm install --no-frozen-lockfile`.** The `pm` is what keeps the clean pnpm's
 * own: a repository with a `clean` script of its own would otherwise have that script run instead. The install gets
 * the environment `setup` gives its own (`installEnvironment`).
 *
 * **One retry, three minutes later, only for a version the registry does not have yet**: a version published moments
 * ago can be missing from a registry's cache. pnpm says so as `ERR_PNPM_NO_MATCHING_VERSION` for a dependency, and for
 * a config dependency as `ERR_PNPM_BAD_CONFIG_DEP` whose cause is that no matching version was found; that code's
 * other causes, an integrity that differs among them, are not retried. The step's time limit covers both attempts and
 * the wait.
 *
 * **A failed install leaves the lockfile as it was**, unless pnpm finished one (a root lifecycle script that failed
 * after the lockfile was written). What pnpm leaves when resolution fails is its config dependency document alone,
 * which is not a lockfile. A finished one is one `PnpmLockDocument` can read.
 *
 * **pnpm may add to `minimumReleaseAgeExclude`** while it installs. The additions are kept and named.
 *
 * @module update/install
 */

import type { PackageManagerInstaller, ToolInstaller } from "@effected/github-actions";
import { PnpmLockDocument, PnpmWorkspaceFile } from "@effected/pnpm";
import type { UpdateMove, UpdateStep } from "@savvy-web/sdk/plan";
import type { Stdio } from "effect";
import { Effect, FileSystem, Option, Path, Ref } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { ChildProcess } from "effect/process";
import type { Host } from "../setup/host.js";
import { captured, makeStepOutput, skippedStep, stepEndOf, updateStep } from "../steps/step-output.js";
import { cutList, reportText } from "./text.js";
import type { Toolchain } from "./toolchain.js";
import { activateToolchain, pnpmChild, pnpmCommand } from "./toolchain.js";

/** How long the one retry waits. */
const RETRY_WAIT = "3 minutes";

const NO_MATCHING_VERSION =
	/ERR_PNPM_NO_MATCHING_VERSION(?![A-Z_])|Failed to resolve config dependency \S+: No matching version found/;

/** The contract's bounds of `exclusionsAdded`. */
const MAX_EXCLUSIONS = 100;
const MAX_EXCLUSION_LENGTH = 256;

/** The install once it ended. */
export interface InstallResult {
	readonly step: UpdateStep;
	/** The pnpm and Node that everything after the install runs with. */
	readonly toolchain: Toolchain;
	/** What pnpm added to `minimumReleaseAgeExclude`, when it added anything. */
	readonly exclusionsAdded?: ReadonlyArray<string>;
}

const bytesOf = (file: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.option(fs.readFile(file)));

/** Whether `lockfile` is one pnpm finished writing. */
const isFinished = (lockfile: Uint8Array) =>
	PnpmLockDocument.parse(new TextDecoder().decode(lockfile)).pipe(
		Effect.as(true),
		Effect.orElseSucceed(() => false),
	);

/** The workspace file's `minimumReleaseAgeExclude`; nothing when it cannot be read. */
const exclusions = (workspaceFile: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const { value } = yield* PnpmWorkspaceFile.parse(yield* fs.readFileString(workspaceFile));
		const list = value.minimumReleaseAgeExclude;
		return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : [];
	}).pipe(Effect.orElseSucceed((): Array<string> => []));

/** Puts the lockfile back as it was, unless what is there is a finished one. */
const restoreLockfile = (file: string, before: Option.Option<Uint8Array>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const now = yield* bytesOf(file);
		if (Option.isSome(now) && (yield* isFinished(now.value))) return;
		yield* Option.match(before, {
			onNone: () => fs.remove(file, { force: true }),
			onSome: (bytes) => fs.writeFile(file, bytes),
		});
	}).pipe(Effect.catch((error) => Effect.logError(`The lockfile could not be put back: ${error.message}`)));

/** Installs after the update's edits. Never fails. */
export const runInstall = (params: {
	/** The files the update changed: nothing is installed when there are none. */
	readonly changed: ReadonlyArray<string>;
	readonly moves: ReadonlyArray<UpdateMove>;
	/** The toolchain `setup` installed. */
	readonly current: Toolchain;
	readonly host: Host;
	readonly workspace: string;
	/** The runner's temp directory. */
	readonly tempDirectory: string;
	/** The action's whole environment. */
	readonly environment: Readonly<Record<string, string>>;
	/** The plan's Turbo variables, or nothing. */
	readonly turboEnvironment: Readonly<Record<string, string>>;
	/** The store directory, when the store is cached. */
	readonly store?: string | undefined;
	readonly secrets: ReadonlyArray<string>;
	readonly timeoutSeconds?: number | undefined;
}): Effect.Effect<
	InstallResult,
	never,
	| FileSystem.FileSystem
	| Path.Path
	| ChildProcessSpawner.ChildProcessSpawner
	| Stdio.Stdio
	| ToolInstaller
	| PackageManagerInstaller
	| HttpClient.HttpClient
> =>
	Effect.gen(function* () {
		if (params.changed.length === 0) return { step: skippedStep({ step: "install" }), toolchain: params.current };
		const path = yield* Path.Path;
		const lockfile = path.join(params.workspace, "pnpm-lock.yaml");
		const workspaceFile = path.join(params.workspace, "pnpm-workspace.yaml");
		const before = yield* bytesOf(lockfile);
		const excludedBefore = new Set(yield* exclusions(workspaceFile));
		const active = yield* Ref.make(params.current);
		const output = makeStepOutput(params.secrets);

		const body = Effect.gen(function* () {
			const toolchain = yield* activateToolchain(params);
			yield* Ref.set(active, toolchain);
			const options = yield* pnpmChild({
				...params,
				toolchain,
				root: params.workspace,
				platform: params.host.platform,
				variables: params.turboEnvironment,
			});
			const pnpm = (args: ReadonlyArray<string>) =>
				Effect.gen(function* () {
					const line = `$ pnpm ${args.join(" ")}`;
					yield* Effect.log(line);
					output.line(line);
					return yield* captured(ChildProcess.make(pnpmCommand(toolchain), args, options), output, {
						watch: NO_MATCHING_VERSION,
					});
				});

			const cleaned = stepEndOf(output, yield* pnpm(["pm", "clean", "--lockfile"]));
			if (cleaned.conclusion !== "success") return cleaned;
			const install = pnpm(["install", "--no-frozen-lockfile"]);
			const first = yield* install;
			const ended = stepEndOf(output, first);
			if (ended.conclusion === "success" || !first.matched) return ended;
			yield* Effect.logWarning(
				`A version pnpm needs is not on the registry yet. Installing once more in ${RETRY_WAIT}.`,
			);
			yield* Effect.sleep(RETRY_WAIT);
			return stepEndOf(output, yield* install);
		});

		const step = yield* updateStep(
			{ step: "install", output, timeoutSeconds: params.timeoutSeconds },
			Effect.scoped(body),
		);
		if (step.conclusion !== "success") yield* restoreLockfile(lockfile, before);

		const added = (yield* exclusions(workspaceFile)).filter((entry) => !excludedBefore.has(entry));
		const { kept } = cutList(added, MAX_EXCLUSIONS);
		return {
			step,
			toolchain: yield* Ref.get(active),
			...(kept.length === 0 ? {} : { exclusionsAdded: kept.map((entry) => reportText(entry, MAX_EXCLUSION_LENGTH)) }),
		};
	});
