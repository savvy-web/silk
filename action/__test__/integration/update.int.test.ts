/**
 * The install, the changesets and the scripts of an update with the real pnpm on `PATH`, against a registry on this
 * machine that serves four made-up versions. Nothing else is asked of anything.
 *
 * What only the real pnpm says is checked here: that `pnpm pm clean --lockfile` is pnpm's own where the repository has
 * a `clean` script, what the lockfile holds after a resolution that failed, and that the dependency changesets can be
 * written on a depth-1 clone, after an install that succeeded and after one that did not.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { PackageManagerInstaller, ToolInstaller } from "@effected/github-actions";
import { Effect, Fiber, FileSystem, Layer, Option, Sink, Stdio } from "effect";
import { TestClock } from "effect/testing";
import { runAfter } from "../../src/update/after.js";
import { changesetsLayer, runChangesets } from "../../src/update/changesets.js";
import { runInstall } from "../../src/update/install.js";
import type { Toolchain } from "../../src/update/toolchain.js";
import type { LogLine } from "../utils/doubles.js";
import { captureLogger } from "../utils/doubles.js";
import { checksumClient } from "../utils/runtimes.js";

/** Far above what a case takes on an idle machine, so that a loaded one fails nothing. */
const TIMEOUT = 240_000;

const PNPM_DIRECTORY = (process.env.PATH ?? "")
	.split(delimiter)
	.find((directory) => existsSync(join(directory, "pnpm"))) as string;

const DEP = "@x/dep";
const PLUGIN = "@x/pnpm-plugin-catalog";

/** A plugin whose hook serves the catalog `served` with `@x/dep` at `version`. */
const pnpmfile = (version: string) =>
	`module.exports={hooks:{updateConfig(c){c.catalogs??={};c.catalogs.served={"${DEP}":"${version}"};return c}}}\n`;

const PUBLISHED: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>> = {
	[DEP]: { "1.0.0": {}, "1.1.0": {} },
	[PLUGIN]: {
		"1.0.0": { "pnpmfile.cjs": pnpmfile("1.0.0") },
		"1.1.0": { "pnpmfile.cjs": pnpmfile("1.1.0") },
	},
};

/** The registry, listening until the scope closes. */
const startRegistry = (root: string) =>
	Effect.gen(function* () {
		const tarballs = new Map<string, Buffer>();
		for (const [name, versions] of Object.entries(PUBLISHED)) {
			for (const [version, files] of Object.entries(versions)) {
				const directory = `${root}/published/${name.replace("/", "-")}-${version}`;
				mkdirSync(`${directory}/package`, { recursive: true });
				writeFileSync(`${directory}/package/package.json`, JSON.stringify({ name, version }));
				for (const [file, text] of Object.entries(files)) writeFileSync(`${directory}/package/${file}`, text);
				execFileSync("tar", ["czf", `${directory}.tgz`, "-C", directory, "package"]);
				tarballs.set(`${name}/${version}`, readFileSync(`${directory}.tgz`));
			}
		}
		// Long before any release age pnpm may ask for.
		const published = "2020-01-01T00:00:00.000Z";
		let url = "";
		const server = createServer((request, response) => {
			const path = decodeURIComponent((request.url ?? "/").split("?")[0] ?? "").slice(1);
			const [name = "", tarball] = path.split("/-/");
			if (tarball !== undefined) {
				// The npm convention, which pnpm builds for itself from a lockfile that records no URL.
				const file = `${name.split("/").at(-1)}-`;
				const bytes = tarballs.get(`${name}/${tarball.slice(file.length).replace(/\.tgz$/, "")}`);
				response.writeHead(bytes === undefined ? 404 : 200);
				response.end(bytes);
				return;
			}
			const versions = Object.keys(PUBLISHED[name] ?? {});
			if (versions.length === 0) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end('{"error":"Not found"}');
				return;
			}
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					name,
					"dist-tags": { latest: versions.at(-1) },
					time: Object.fromEntries(["created", "modified", ...versions].map((key) => [key, published])),
					versions: Object.fromEntries(
						versions.map((version) => {
							const bytes = tarballs.get(`${name}/${version}`) as Buffer;
							const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
							return [
								version,
								{
									name,
									version,
									dist: { tarball: `${url}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, integrity },
								},
							];
						}),
					),
				}),
			);
		});
		yield* Effect.acquireRelease(
			Effect.callback<void>((resume) => {
				server.listen(0, "127.0.0.1", () => resume(Effect.void));
			}),
			() =>
				Effect.sync(() => {
					server.closeAllConnections();
					server.close();
				}),
		);
		const address = server.address();
		url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
		return url;
	});

const put = (root: string, files: Readonly<Record<string, unknown>>) => {
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(dirname(`${root}/${file}`), { recursive: true });
		writeFileSync(`${root}/${file}`, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
	}
};

const workspaceFile = (plugin: string) => `packages:\n  - packages/*\nconfigDependencies:\n  "${PLUGIN}": ${plugin}\n`;

const member = (more: Readonly<Record<string, string>> = {}) => ({
	name: "@x/a",
	version: "1.0.0",
	dependencies: { [DEP]: "catalog:served", ...more },
});

/**
 * A depth-1 clone of a workspace installed with the old plugin, its packages installed as `setup` would have left
 * them for a plan with no install: not at all.
 */
const arrange = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-update-pnpm-" }));
	const registry = yield* startRegistry(temp);
	const environment = {
		PATH: [PNPM_DIRECTORY, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
		HOME: `${temp}/home`,
	};
	const git = (cwd: string, ...args: ReadonlyArray<string>) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: {
				...environment,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_SYSTEM: "/dev/null",
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@example.com",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@example.com",
			},
		}).trim();

	const origin = `${temp}/origin`;
	mkdirSync(`${temp}/home`, { recursive: true });
	put(origin, {
		".npmrc": `registry=${registry}/\n`,
		".gitignore": "node_modules\n",
		"package.json": {
			name: "root",
			version: "0.0.0",
			private: true,
			scripts: { clean: "echo THE-REPOSITORYS-OWN-CLEAN" },
		},
		"pnpm-workspace.yaml": workspaceFile("1.0.0"),
		"packages/a/package.json": member(),
		".changeset/config.json": { changelog: false, commit: false, access: "public" },
	});
	const store = `${temp}/store`;
	// The new plugin is installed by the update; the old one is what the commit has. Not waited for synchronously:
	// the registry pnpm asks is served by this process.
	yield* Effect.promise(
		() =>
			new Promise<void>((resolve, reject) => {
				execFile(
					`${PNPM_DIRECTORY}/pnpm`,
					["install"],
					{
						cwd: origin,
						// A store of its own, so that the old plugin is not in the update's: the replay has to fetch it.
						env: { ...environment, pnpm_config_store_dir: `${temp}/origin-store`, pnpm_config_pm_on_fail: "error" },
					},
					(error, stdout) => (error === null ? resolve() : reject(new Error(`${error.message}\n${stdout}`))),
				);
			}),
	);
	git(origin, "init", "-q", "-b", "main");
	git(origin, "add", "-A");
	git(origin, "commit", "-q", "-m", "one");
	git(origin, "commit", "-q", "--allow-empty", "-m", "two");
	const root = `${temp}/clone`;
	git(temp, "clone", "-q", "--depth", "1", `file://${origin}`, root);

	const toolchain: Toolchain = {
		manager: { name: "pnpm", version: "12", binDir: Option.some(PNPM_DIRECTORY), verified: false },
		runtimes: [],
		pathPrepends: [PNPM_DIRECTORY],
	};
	const lockfile = () => readFileSync(`${root}/pnpm-lock.yaml`, "utf8");
	const install = {
		changed: ["pnpm-workspace.yaml"],
		moves: [],
		current: toolchain,
		host: { platform: "linux", arch: "x64" } as const,
		workspace: root,
		tempDirectory: temp,
		environment,
		turboEnvironment: {},
		store,
		secrets: [],
	};
	// A pnpm told apart from the one on `PATH`: it notes each call, and a variable only the layer's `env` carries.
	const replayed = `${temp}/replayed`;
	const replayPnpm = `${temp}/replay-pnpm`;
	writeFileSync(
		replayPnpm,
		`#!/bin/sh\nprintf '%s %s\\n' "$SILK_REPLAY" "$*" >> '${replayed}'\nexec '${PNPM_DIRECTORY}/pnpm' "$@"\n`,
		{ mode: 0o755 },
	);
	const changesets = runChangesets({ root, from: git(root, "rev-parse", "HEAD"), secrets: [] }).pipe(
		Effect.provide(
			changesetsLayer(root, {
				command: replayPnpm,
				// The replay inherits this process's environment, the test runner's `NODE_OPTIONS` among it.
				env: { ...environment, pnpm_config_store_dir: store, SILK_REPLAY: "told", NODE_OPTIONS: "" },
			}),
		),
	);
	const replays = () => (existsSync(replayed) ? readFileSync(replayed, "utf8") : "");
	const written = () =>
		readdirSync(`${root}/.changeset`)
			.filter((file) => file.endsWith(".md"))
			.map((file) => readFileSync(`${root}/.changeset/${file}`, "utf8"));
	return { root, temp, environment, toolchain, store, lockfile, install, changesets, written, replays };
});

/** `log` keeps what the commands printed, where given. */
const layers = (lines: Array<LogLine>, log: Array<string> = []) => {
	const installers = Layer.mergeAll(
		ToolInstaller.layerTest(),
		PackageManagerInstaller.layerTest(),
		checksumClient().layer,
	);
	const sink = () =>
		Sink.forEachArray((chunks: ReadonlyArray<string | Uint8Array>) =>
			Effect.sync(() => {
				for (const chunk of chunks) log.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			}),
		);
	const stdio = Stdio.layerTest({ stdout: sink, stderr: sink });
	return Layer.mergeAll(NodeServices.layer, stdio, installers, captureLogger(lines));
};

/** Waits, on the real clock, until the install says it will try again. */
const awaitRetry = (lines: ReadonlyArray<LogLine>) =>
	TestClock.withLive(
		Effect.gen(function* () {
			const retrying = () => lines.some((each) => each.message.includes("in 3 minutes"));
			for (let tries = 0; tries < 1200 && !retrying(); tries += 1) yield* Effect.sleep("50 millis");
			assert.isTrue(retrying(), lines.map((each) => each.message).join("\n"));
		}),
	);

describe("an update with the real pnpm", () => {
	it.effect(
		"remakes the lockfile with pnpm's own clean, writes the changeset and runs the repository's script",
		() => {
			const log: Array<string> = [];
			return Effect.gen(function* () {
				const given = yield* arrange;
				writeFileSync(`${given.root}/pnpm-workspace.yaml`, workspaceFile("1.1.0"));

				const installed = yield* runInstall(given.install);
				assert.strictEqual(installed.step.conclusion, "success", installed.step.output);
				assert.include(given.lockfile(), `${DEP}@1.1.0`);
				assert.notInclude(given.lockfile(), `${DEP}@1.0.0`);
				// pnpm's own clean ran, not the repository's script of the same name.
				assert.notInclude(log.join(""), "THE-REPOSITORYS-OWN-CLEAN");

				const changed = yield* given.changesets;
				assert.strictEqual(changed.conclusion, "success", changed.output);
				// The catalog of the old commit was fetched with the pnpm and the variables the layer was given.
				assert.match(given.replays(), /^told /m);
				const [changeset = ""] = given.written();
				assert.include(changeset, DEP);
				assert.include(changeset, "1.1.0");

				const [cleaned] = yield* runAfter({
					scripts: ["clean"],
					root: given.root,
					toolchain: given.toolchain,
					platform: "linux",
					tempDirectory: given.temp,
					environment: given.environment,
					variables: {},
					store: given.store,
					secrets: [],
				});
				assert.strictEqual(cleaned?.conclusion, "success", cleaned?.output);
				assert.include(log.join(""), "THE-REPOSITORYS-OWN-CLEAN");
			}).pipe(Effect.scoped, Effect.provide(layers([], log)));
		},
		TIMEOUT,
	);

	it.effect(
		"retries a config dependency version that is not there, and puts the lockfile back",
		() => {
			const lines: Array<LogLine> = [];
			return Effect.gen(function* () {
				const given = yield* arrange;
				const before = given.lockfile();
				writeFileSync(`${given.root}/pnpm-workspace.yaml`, workspaceFile("9.9.9"));

				const fiber = yield* Effect.forkChild(runInstall(given.install));
				yield* awaitRetry(lines);
				yield* TestClock.adjust("3 minutes");
				const installed = yield* Fiber.join(fiber);
				assert.strictEqual(installed.step.conclusion, "failure");
				assert.include(installed.step.output as string, "ERR_PNPM_BAD_CONFIG_DEP");
				assert.include(installed.step.output as string, "No matching version found");
				assert.strictEqual(given.lockfile(), before);
			}).pipe(Effect.scoped, Effect.provide(layers(lines)));
		},
		TIMEOUT,
	);

	it.effect(
		"retries a version that is not there, puts the lockfile back and still writes the changeset",
		() => {
			const lines: Array<LogLine> = [];
			return Effect.gen(function* () {
				const given = yield* arrange;
				const before = given.lockfile();
				writeFileSync(`${given.root}/pnpm-workspace.yaml`, workspaceFile("1.1.0"));
				put(given.root, { "packages/a/package.json": member({ "@x/other": "npm:@x/dep@9.9.9" }) });

				const fiber = yield* Effect.forkChild(runInstall(given.install));
				yield* awaitRetry(lines);
				yield* TestClock.adjust("3 minutes");
				const installed = yield* Fiber.join(fiber);
				assert.strictEqual(installed.step.conclusion, "failure");
				assert.include(installed.step.output as string, "ERR_PNPM_NO_MATCHING_VERSION");
				assert.strictEqual(given.lockfile(), before);

				const changed = yield* given.changesets;
				assert.strictEqual(changed.conclusion, "success", changed.output);
				assert.include(given.written().join("\n"), "1.1.0");
			}).pipe(Effect.scoped, Effect.provide(layers(lines)));
		},
		TIMEOUT,
	);
});
