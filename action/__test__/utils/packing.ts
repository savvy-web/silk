/**
 * What the suites that pack share: a release's packages on disk as a prod build leaves them, a pinned `npm` that is
 * a real program on disk, and the arrangement that hands both to the code under test.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * The fake `npm` answers `--version` with the version asked for and `pack --json <dir> --pack-destination <out>` with a
 * tarball whose bytes are the manifest's, and records what it was run with: its arguments, its directory and what that
 * held, the user and global configuration it was given, and a few variables. A file named `PACK-FAILS` in the packed
 * directory makes it fail, a `PACK-KILLED` file has it killed after it printed the same, and a `PACK-SIZE` file sets the
 * tarball's size.
 */

import { dirname } from "node:path";
import { Effect, FileSystem, Path } from "effect";
import type { InstalledRuntime } from "../../src/setup/runtimes.js";
import type { InstallCall } from "./package-manager.js";
import { recordingManagerInstaller, stageManager } from "./package-manager.js";

/** This machine as `RUNNER_OS` and the setup phase's host say it, for what runs a real process. */
export const RUNNER_OS = process.platform === "darwin" ? "macOS" : "Linux";
export const HOST = { platform: process.platform === "darwin" ? "darwin" : "linux", arch: "x64" } as const;

/** The npm a packages source of these suites names. */
export const NPM = { version: "11.6.2", integrity: `sha512.${"a".repeat(128)}` } as const;

/** What the fake npm printed on a failed pack, which must reach the log and nothing else. */
export const NPM_ERROR = "npm error code E-distinctive-7c1d";

/** One run of the fake npm. */
export interface PackRun {
	readonly argv: ReadonlyArray<string>;
	readonly cwd: string;
	readonly held: ReadonlyArray<string>;
	readonly userconfig: string | null;
	readonly globalconfig: string | null;
	readonly path: ReadonlyArray<string>;
	readonly variables: Readonly<Record<string, string>>;
}

const fakeNpm = (record: string): string => `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log(${JSON.stringify(NPM.version)}); process.exit(0); }
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const env = process.env;
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({
	argv,
	cwd: fs.realpathSync(process.cwd()),
	held: fs.readdirSync("."),
	userconfig: env.npm_config_userconfig === undefined ? null : read(env.npm_config_userconfig),
	globalconfig: env.npm_config_globalconfig === undefined ? null : read(env.npm_config_globalconfig),
	path: env.PATH.split(path.delimiter),
	variables: Object.fromEntries(Object.entries(env).filter(([name]) =>
		/^(npm_config_registry|NPM_CONFIG_REGISTRY|INPUT_|STATE_|ACTIONS_|KEPT)/.test(name))),
}) + "\\n");
const directory = argv[2], out = argv[argv.indexOf("--pack-destination") + 1];
if (fs.existsSync(path.join(directory, "PACK-FAILS"))) { console.error(${JSON.stringify(NPM_ERROR)}); process.exit(1); }
if (fs.existsSync(path.join(directory, "PACK-KILLED"))) {
	fs.writeSync(2, ${JSON.stringify(NPM_ERROR)} + "\\n");
	process.kill(process.pid, "SIGKILL");
}
const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
const filename = manifest.name.replace("@", "").replace("/", "-") + "-" + manifest.version + ".tgz";
const target = path.join(out, filename);
fs.writeFileSync(target, JSON.stringify(manifest));
const size = read(path.join(directory, "PACK-SIZE"));
if (size !== null) fs.truncateSync(target, Number(size));
const bytes = fs.readFileSync(target);
console.log(JSON.stringify([{ name: manifest.name, version: manifest.version, filename,
	integrity: "sha512-" + crypto.createHash("sha512").update(bytes).digest("base64"), size: bytes.length }]));
`;

/** The pinned npm on disk, the installer that answers with it, and what it was asked. */
export const stageNpm = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-npm-" });
	const record = `${root}/runs.jsonl`;
	const staged = yield* stageManager("npm", fakeNpm(record));
	const installs: Array<InstallCall> = [];
	const layer = recordingManagerInstaller(installs, () => staged);
	const runs = fs.readFileString(record).pipe(
		Effect.map((text) =>
			text
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => JSON.parse(line) as PackRun),
		),
		Effect.orElseSucceed((): ReadonlyArray<PackRun> => []),
	);
	return { binDir: staged.binDir, installs, layer, runs };
});

/** The runtimes setup installed, as far as packing reads them: `node`, the one running this suite. */
export const RUNTIMES: ReadonlyArray<InstalledRuntime> = [
	{ name: "node", version: "22.11.0", binDir: dirname(process.execPath), verified: false },
];

/** One registry a built package is bound to. */
export interface BuiltTarget {
	readonly id: string;
	readonly group?: string;
	readonly registry?: string;
	readonly releases?: string;
}

/** A package of the repository as its build left it. */
export interface BuiltPackage {
	/** Relative to the workspace. */
	readonly path: string;
	readonly name: string;
	readonly version: string;
	/** The source manifest's other keys. */
	readonly source?: Readonly<Record<string, unknown>>;
	/** Absent means one `npm` target on npmjs; `null` means the build wrote no `targets.json`. */
	readonly targets?: ReadonlyArray<BuiltTarget> | null;
	/** The built manifest's other keys, the same in every group. */
	readonly built?: Readonly<Record<string, unknown>>;
	/** Whether each group has a `meta/` folder with the API model; default true. */
	readonly meta?: boolean;
	/** Files added to each group's `pkg` directory. */
	readonly files?: Readonly<Record<string, string>>;
}

/** Writes `packages` under `workspace` as a prod build leaves them. */
export const writeBuild = (workspace: string, packages: ReadonlyArray<BuiltPackage>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const write = (file: string, content: unknown) =>
			fs
				.makeDirectory(path.dirname(file), { recursive: true })
				.pipe(
					Effect.andThen(fs.writeFileString(file, typeof content === "string" ? content : JSON.stringify(content))),
				);
		for (const built of packages) {
			const directory = path.join(workspace, built.path);
			const { name, version } = built;
			yield* write(path.join(directory, "package.json"), { name, version, private: true, ...built.source });
			if (built.targets === null) continue;
			const targets = built.targets ?? [{ id: "npm" }];
			const groups = [...new Set(targets.map((target) => target.group ?? target.id))];
			yield* write(path.join(directory, "dist/prod/targets.json"), {
				groups: groups.map((id) => ({ id, name, dir: `dist/prod/${id}/pkg` })),
				targets: targets.map((target) => ({
					id: target.id,
					group: target.group ?? target.id,
					name,
					registry: target.registry ?? "https://registry.npmjs.org",
					...(target.releases === undefined ? {} : { releases: target.releases }),
				})),
			});
			for (const group of groups) {
				const root = path.join(directory, "dist/prod", group);
				yield* write(path.join(root, "pkg/package.json"), {
					name,
					version,
					private: false,
					license: "MIT",
					...built.built,
				});
				for (const [file, content] of Object.entries(built.files ?? {})) {
					yield* write(path.join(root, "pkg", file), content);
				}
				if (built.meta === false) continue;
				const unscoped = name.split("/").at(-1) ?? name;
				yield* write(path.join(root, "meta", `${unscoped}.api.json`), { model: name });
				yield* write(path.join(root, "meta/bundle.json"), { spec: 1, registries: [] });
			}
		}
	});
