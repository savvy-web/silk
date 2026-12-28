/**
 * A whole `update` plan run through the real program: a real git repository, a scripted pnpm, a seeded registry and a
 * recording artifact upload.
 *
 * Helper code only, never a test.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Sha256Hex } from "@effected/crypto";
import type { Artifact } from "@effected/github-actions";
import { ArtifactError, Checkout, CheckoutRefNotFoundError, CheckoutResult } from "@effected/github-actions";
import type { RegistrySeed } from "@effected/npm";
import { NpmRegistry } from "@effected/npm";
import type { PlanCache, SetupBiome, UpdateOperation, UpdateReport } from "@savvy-web/sdk/plan";
import {
	ChangesSource,
	Plan,
	PlanArtifact,
	PlanCheckout,
	PlanIdentity,
	PlanSetup,
	SetupPackageManager,
	SetupRuntime,
} from "@savvy-web/sdk/plan";
import { Effect, FileSystem, Layer, Sink, Stdio } from "effect";
import type { DependencyCache } from "../../src/setup/dependency-cache.js";
import { recordingArtifact } from "./artifact.js";
import { managerWithInstallScript, recordingManagerInstaller, stageManager } from "./package-manager.js";
import { DISPATCHED, INLINE, REF, runProgram } from "./program.js";
import { makeRepository, shell } from "./repository.js";
import type { FileProvisioning } from "./runtimes.js";
import { recordingInstaller, stageRuntime, versionScript } from "./runtimes.js";
import { seed, update } from "./update.js";

const PNPM = "12.10.1";
const NODE = "22.11.0";

/** The lockfile the repository is committed with. */
const OLD_LOCK = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";

/** A lockfile that names the Silk the root has, which the renovation reads. */
export const lockWith = (silk: string, mark = "new"): string =>
	`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      '@savvy-web/silk':\n        specifier: ^${silk}\n        version: ${silk}\n\n# ${mark}\n`;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** The root manifest the repository is committed with. */
const ROOT_MANIFEST = json({
	name: "root",
	private: true,
	scripts: { one: "one", two: "two" },
	devEngines: {
		packageManager: { name: "pnpm", version: PNPM },
		runtime: { name: "node", version: NODE },
	},
});

/** The member manifest with `thing` at `range`. */
export const member = (dependencies: Readonly<Record<string, string>> = { thing: "^1.0.0" }): string =>
	json({ name: "a", version: "1.0.0", dependencies });

const FILES: Readonly<Record<string, string>> = {
	".gitignore": "node_modules\n",
	"package.json": ROOT_MANIFEST,
	"pnpm-workspace.yaml": "packages:\n  - packages/*\n",
	"pnpm-lock.yaml": OLD_LOCK,
	"packages/a/package.json": member(),
	".changeset/config.json": json({ changelog: false, commit: false, access: "public" }),
};

/** What the scripted pnpm does, as shell text run in the repository. */
export interface PnpmScript {
	/** `pnpm install`; the default writes a new lockfile. */
	readonly install?: string;
	/** `pnpm run <name>`, by name; a name with none does nothing. */
	readonly scripts?: Readonly<Record<string, string>>;
}

/** Shell that writes `text` to `file`, byte for byte. */
export const writes = (file: string, text: string): string =>
	`/bin/mkdir -p "$(/usr/bin/dirname '${file}')"; printf '%s' '${text.replaceAll("'", `'\\''`)}' > '${file}'`;

export interface UpdateRun {
	/** Files laid over the fixture repository before its one commit; `undefined` leaves one out. */
	readonly files?: Readonly<Record<string, string | undefined>>;
	readonly operation?: Partial<ConstructorParameters<typeof UpdateOperation>[0]>;
	readonly pnpm?: PnpmScript;
	/** The registry, by default `thing` 1.0.0 and 2.0.0. */
	readonly registry?: RegistrySeed;
	readonly dispatched?: boolean;
	readonly supplied?: Readonly<Record<string, string>>;
	readonly runner?: Readonly<Record<string, string>>;
	readonly cache?: PlanCache;
	/** A Biome the plan's setup asks for, and what answers each install of one. */
	readonly biome?: { readonly tool: SetupBiome; readonly files: FileProvisioning };
	readonly dependencyCache?: Layer.Layer<DependencyCache>;
	readonly uploadFails?: boolean;
	/** The checkout fails: the plan's ref is not there. */
	readonly checkoutFails?: boolean;
	/** Run in the repository after its commit, before the action; what it answers runs before the directory goes. */
	readonly arrange?: (workspace: string) => () => void;
}

const put = (root: string, files: Readonly<Record<string, string | undefined>>): void => {
	for (const [file, text] of Object.entries(files)) {
		if (text === undefined) continue;
		mkdirSync(dirname(`${root}/${file}`), { recursive: true });
		writeFileSync(`${root}/${file}`, text);
	}
};

/** Runs the plan and answers everything a case looks at. */
export const runUpdatePlan = (given: UpdateRun = {}) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const repository = yield* makeRepository(":");
			const { workspace } = repository;
			put(workspace, { ...FILES, ...given.files });
			shell(workspace, "git add -A -f\ngit commit -q -m files");
			const commit = shell(workspace, "git rev-parse HEAD");
			const undo = given.arrange?.(workspace);
			if (undo !== undefined) yield* Effect.addFinalizer(() => Effect.sync(undo));

			const home = yield* fs.makeTempDirectoryScoped({ prefix: "silk-update-home-" });
			const calls = `${home}/calls`;
			const scripts = Object.entries(given.pnpm?.scripts ?? {})
				.map(([name, body]) => `    ${name}) ${body} ;;`)
				.join("\n");
			const manager = yield* stageManager(
				"pnpm",
				managerWithInstallScript(
					PNPM,
					[
						`printf '%s\\n' "$*" >> '${calls}'`,
						'if [ "$1" = "pm" ]; then /bin/rm -f pnpm-lock.yaml; exit 0; fi',
						'if [ "$1" = "install" ]; then',
						given.pnpm?.install ?? writes("pnpm-lock.yaml", lockWith("6.0.0")),
						"  exit 0",
						"fi",
						'if [ "$1" = "run" ]; then',
						'  case "$2" in',
						scripts,
						"    *) : ;;",
						"  esac",
						"fi",
					].join("\n"),
				),
			);
			const node = yield* stageRuntime("node", versionScript("node", NODE));

			const upload = recordingArtifact(() =>
				given.uploadFails === true
					? new ArtifactError({ reason: "transferFailed", artifact: "changes-2", status: 500 })
					: undefined,
			);
			const printed: Array<string> = [];
			const sink = () =>
				Sink.forEachArray((chunks: ReadonlyArray<string | Uint8Array>) =>
					Effect.sync(() => {
						for (const chunk of chunks) {
							printed.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
						}
					}),
				);

			const plan = new Plan({
				$schema: PlanIdentity.$id,
				id: "pln_1",
				checkout: new PlanCheckout({ ref: REF, sha: commit }),
				setup: new PlanSetup({
					runtimes: [new SetupRuntime({ name: "node", version: NODE, sha256: Sha256Hex.make("d".repeat(64)) })],
					packageManager: new SetupPackageManager({ name: "pnpm", version: PNPM }),
					...(given.biome === undefined ? {} : { tools: [given.biome.tool] }),
				}),
				artifacts: [
					new PlanArtifact({ name: "changes", retentionDays: 3, source: new ChangesSource({ kind: "changes" }) }),
				],
				...(given.cache === undefined ? {} : { cache: given.cache }),
				operations: [
					update({
						repository: "o/r",
						configDependencies: {},
						dependencies: { thing: "latest" },
						...given.operation,
					}),
				],
			});

			const run = yield* runProgram({
				plan,
				supplied: { ...(given.dispatched === true ? DISPATCHED : INLINE), ...given.supplied },
				runner: { HOME: home, ...given.runner },
				workspace,
				checkout: Checkout.recording(
					given.checkoutFails === true
						? new CheckoutRefNotFoundError({ ref: REF })
						: new CheckoutResult({ ref: REF, commit, path: ".", repository: { owner: "o", name: "r" } }),
				),
				installer: recordingInstaller([], () => node, given.biome?.files),
				managerInstaller: recordingManagerInstaller([], () => manager),
				artifact: upload.layer as Layer.Layer<Artifact>,
				registry: NpmRegistry.layerSeeded(given.registry ?? seed({ thing: { versions: ["1.0.0", "2.0.0"] } })),
				stdio: Stdio.layerTest({ stdout: sink, stderr: sink }),
				...(given.dependencyCache === undefined ? {} : { dependencyCache: given.dependencyCache }),
			});

			const written = run.outputs.sets.filter((entry) => entry.name === "result").at(-1)?.value;
			const result = JSON.parse(written ?? "null") as {
				readonly conclusion: string;
				readonly phases: ReadonlyArray<{ readonly name: string; readonly conclusion: string }>;
				readonly operations: ReadonlyArray<{
					readonly id: string;
					readonly conclusion: string;
					readonly update?: typeof UpdateReport.Encoded;
				}>;
				readonly artifacts?: ReadonlyArray<{ readonly name: string }>;
			};
			const operation = result.operations[0];
			const report = operation?.update;
			const uploaded = upload.uploads[0];
			const document =
				uploaded === undefined
					? undefined
					: (JSON.parse(new TextDecoder().decode(uploaded.bytes)) as {
							readonly files: ReadonlyArray<{ path: string; content?: string; deleted?: true }>;
						});
			return {
				...run,
				result,
				resultBytes: written?.length ?? 0,
				operation,
				report,
				upload,
				document,
				/** The paths of the uploaded document. */
				paths: document?.files.map((file) => file.path) ?? [],
				contentOf: (path: string) => document?.files.find((file) => file.path === path)?.content,
				/** `step: conclusion`, or `after one: conclusion`, in order. */
				steps: (report?.steps ?? []).map(
					(step) => `${step.step}${step.script === undefined ? "" : ` ${step.script}`}: ${step.conclusion}`,
				),
				stepNamed: (name: string, script?: string) =>
					report?.steps.find((step) => step.step === name && step.script === script),
				pnpmCalls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
				printed: printed.join(""),
				/** The lockfile as the run left it. */
				lockfile: readFileSync(`${workspace}/pnpm-lock.yaml`, "utf8"),
			};
		}),
	).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer)));
