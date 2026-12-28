/**
 * A whole `update` plan through the built bundle, with the real pnpm on `PATH`: a checkout from a git server on this
 * machine, a registry on this machine that serves made-up versions, and a stand-in for the artifact service. What is
 * uploaded is unzipped and read. Nothing else is asked of anything.
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { CHANGES_FILE, ChangesDocument, PlanIdentity, RunResult } from "@savvy-web/sdk/plan";
import { Effect, FileSystem, Schema } from "effect";
import { runnerInputs } from "../utils/action-manifest.js";
import type { Published } from "../utils/npm-server.js";
import { startRegistry } from "../utils/npm-server.js";
import { runBundleAsync } from "../utils/runner.js";

/** Far above what the case takes on an idle machine, so that a loaded one fails nothing. */
const TIMEOUT = 300_000;

const distDir = fileURLToPath(new URL("../../dist", import.meta.url));

const PNPM_DIRECTORY = (process.env.PATH ?? "")
	.split(delimiter)
	.find((directory) => existsSync(join(directory, "pnpm"))) as string;

const DEP = "@x/dep";
const CATALOG_DEP = "@x/served";
const PLUGIN = "@x/pnpm-plugin-catalog";

/** A plugin whose hook serves the catalog `served` with `@x/served` at `version`. */
const pnpmfile = (version: string) =>
	`module.exports={hooks:{updateConfig(c){c.catalogs??={};c.catalogs.served={"${CATALOG_DEP}":"${version}"};return c}}}\n`;

const PUBLISHED: Published = {
	[DEP]: { "1.0.0": {}, "1.1.0": {} },
	[CATALOG_DEP]: { "1.0.0": {}, "1.1.0": {} },
	[PLUGIN]: { "1.0.0": { "pnpmfile.cjs": pnpmfile("1.0.0") }, "1.1.0": { "pnpmfile.cjs": pnpmfile("1.1.0") } },
};
const NODE_DIGEST = "d".repeat(64);
const NODE = process.versions.node;

/** Listens on a free loopback port until the scope closes, and answers the address. */
const listen = (server: Server) =>
	Effect.acquireRelease(
		Effect.callback<string>((resume) => {
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				resume(
					Effect.succeed(`http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`),
				);
			});
		}),
		() =>
			Effect.sync(() => {
				server.closeAllConnections();
				server.close();
			}),
	);

const bodyOf = async (request: IncomingMessage): Promise<Buffer> => {
	const chunks: Array<Buffer> = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
};

/** `git http-backend` over the repositories under `root`, which is what a checkout fetches from. */
const gitServer = (root: string) =>
	createServer((request: IncomingMessage, response: ServerResponse) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const backend = spawn("git", ["http-backend"], {
			env: {
				PATH: process.env.PATH,
				GIT_PROJECT_ROOT: root,
				GIT_HTTP_EXPORT_ALL: "1",
				PATH_INFO: url.pathname,
				QUERY_STRING: url.search.slice(1),
				REQUEST_METHOD: request.method,
				CONTENT_TYPE: request.headers["content-type"] ?? "",
				HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
				GIT_PROTOCOL: (request.headers["git-protocol"] as string | undefined) ?? "",
			},
		});
		request.pipe(backend.stdin);
		const chunks: Array<Buffer> = [];
		backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		backend.on("close", () => {
			const answer = Buffer.concat(chunks);
			const end = answer.indexOf("\r\n\r\n");
			let status = 200;
			for (const line of answer.subarray(0, end).toString().split("\r\n")) {
				const [name = "", value = ""] = line.split(/: (.*)/s);
				if (name === "Status") status = Number.parseInt(value, 10);
				else response.setHeader(name, value);
			}
			response.writeHead(status);
			response.end(answer.subarray(end + 4));
		});
	});

/** The artifact service: it takes one blob and confirms it. */
const artifactService = (uploads: Array<{ name: string; bytes: Buffer }>) => {
	let pending = Buffer.alloc(0);
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const body = await bodyOf(request);
		if (url.pathname === "/blob") {
			if (url.searchParams.get("comp") !== "blocklist") pending = Buffer.concat([pending, body]);
			response.writeHead(201);
			response.end();
			return;
		}
		response.writeHead(200, { "content-type": "application/json" });
		if (url.pathname.endsWith("/CreateArtifact")) {
			response.end(JSON.stringify({ ok: true, signedUploadUrl: `http://${request.headers.host}/blob?sig=x` }));
			return;
		}
		uploads.push({ name: (JSON.parse(body.toString()) as { name: string }).name, bytes: pending });
		response.end(JSON.stringify({ ok: true, artifactId: "1" }));
	});
	return server;
};

const jwt = [{ alg: "HS256", typ: "JWT" }, { scp: "Actions.Results:run1:job1" }]
	.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
	.concat("c2lnbmF0dXJl")
	.join(".");

const put = (root: string, files: Readonly<Record<string, unknown>>) => {
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(dirname(`${root}/${file}`), { recursive: true });
		writeFileSync(`${root}/${file}`, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
	}
};

describe("dist/ runs an update", () => {
	it.live(
		"from the checkout to the uploaded document, with the real pnpm and a registry on this machine",
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-update-bundle-" }));
				const asked: Array<string> = [];
				// Both versions of the plugin are an hour old, and the repository exempts it from its release age.
				const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
				const registry = yield* startRegistry(temp, PUBLISHED, asked, {
					[`${PLUGIN}@1.0.0`]: anHourAgo,
					[`${PLUGIN}@1.1.0`]: anHourAgo,
				});
				const home = `${temp}/home`;
				const origin = `${temp}/origin`;
				mkdirSync(home, { recursive: true });
				const environment = {
					PATH: [PNPM_DIRECTORY, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
					HOME: home,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_SYSTEM: "/dev/null",
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@example.com",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@example.com",
				};
				const version = execFileSync(`${PNPM_DIRECTORY}/pnpm`, ["--version"], {
					cwd: temp,
					env: environment,
					encoding: "utf8",
				}).trim();
				assert.match(version, /^12\./u, "this suite is about pnpm 12");

				put(origin, {
					".npmrc": `registry=${registry}/\n`,
					".gitignore": "node_modules\n",
					"package.json": {
						name: "root",
						version: "0.0.0",
						private: true,
						scripts: { note: 'node -e "require(\\"fs\\").writeFileSync(\\"noted.txt\\",\\"noted\\\\n\\")"' },
					},
					"pnpm-workspace.yaml": `packages:\n  - packages/*\nminimumReleaseAgeExclude:\n  - "${PLUGIN}"\nconfigDependencies:\n  "${PLUGIN}": 1.0.0\n`,
					"packages/a/package.json": {
						name: "@x/a",
						version: "1.0.0",
						dependencies: { [DEP]: "^1.0.0", [CATALOG_DEP]: "catalog:served" },
					},
					".changeset/config.json": { changelog: false, commit: false, access: "public" },
				});
				// The lockfile the repository is committed with. Not waited for synchronously: this process serves the registry.
				yield* Effect.promise(
					() =>
						new Promise<void>((resolve, reject) => {
							execFile(
								`${PNPM_DIRECTORY}/pnpm`,
								["install", "--lockfile-only"],
								{
									cwd: origin,
									// A store and a cache of its own, so that the run has to fetch the plugin itself.
									env: {
										...environment,
										pnpm_config_store_dir: `${temp}/origin-store`,
										pnpm_config_cache_dir: `${temp}/origin-cache`,
									},
								},
								(error, stdout) => (error === null ? resolve() : reject(new Error(`${error.message}\n${stdout}`))),
							);
						}),
				);
				const git = (...args: ReadonlyArray<string>) =>
					execFileSync("git", args, { cwd: origin, env: environment, encoding: "utf8" }).trim();
				git("init", "-q", "-b", "main");
				git("add", "-A");
				git("commit", "-q", "-m", "one");
				const sha = git("rev-parse", "HEAD");
				const served = `${temp}/served`;
				mkdirSync(`${served}/o`, { recursive: true });
				execFileSync("git", ["clone", "-q", "--bare", origin, `${served}/o/r.git`], { env: environment });

				const uploads: Array<{ name: string; bytes: Buffer }> = [];
				const gitUrl = yield* listen(gitServer(served));
				const resultsUrl = yield* listen(artifactService(uploads));
				const plan = {
					$schema: PlanIdentity.$id,
					id: "pln_update",
					checkout: { ref: "refs/heads/main", sha },
					setup: {
						runtimes: [{ name: "node", version: NODE, sha256: NODE_DIGEST }],
						packageManager: { name: "pnpm", version },
					},
					artifacts: [{ name: "changes", retentionDays: 1, source: { kind: "changes" } }],
					operations: [
						{
							kind: "update",
							id: "update",
							name: "Update",
							repository: "o/r",
							versions: {},
							dependencies: { [DEP]: "latest" },
							after: ["note"],
							timeoutSeconds: 120,
						},
					],
				};
				const run = yield* Effect.promise(() =>
					runBundleAsync({
						distDir,
						inputs: runnerInputs({ plan: JSON.stringify(plan), token: "ghp_UPDATE_BUNDLE_TOKEN_1" }),
						runner: {
							HOME: home,
							GITHUB_REPOSITORY: "o/r",
							GITHUB_REPOSITORY_OWNER: "o",
							GITHUB_EVENT_NAME: "workflow_dispatch",
							GITHUB_REF: "refs/heads/main",
							GITHUB_SHA: sha,
							GITHUB_SERVER_URL: gitUrl,
							GITHUB_RUN_ATTEMPT: "1",
							ACTIONS_RESULTS_URL: `${resultsUrl}/`,
							ACTIONS_RUNTIME_TOKEN: jwt,
						},
						toolCache: [
							{
								tool: "node",
								version: NODE,
								files: { "bin/node": `#!/bin/sh\nexec '${process.execPath}' "$@"\n` },
								sha256: NODE_DIGEST,
							},
							{
								tool: "pnpm",
								version,
								files: {
									"package.json": JSON.stringify({
										name: "pnpm",
										version,
										bin: { pnpm: "bin/pnpm" },
										optionalDependencies: { "@pnpm/exe.linux-x64": version },
									}),
									"bin/pnpm": `#!/bin/sh\nexec '${PNPM_DIRECTORY}/pnpm' "$@"\n`,
								},
							},
						],
					}),
				);
				assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
				assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
				const result = Schema.decodeUnknownSync(RunResult)(JSON.parse(run.main.outputs.result ?? "null"));
				const report = result.operations[0]?.update;
				assert.deepStrictEqual(
					report?.steps.map((step) => `${step.step}: ${step.conclusion}`),
					[
						"resolve: success",
						"install: success",
						"renovate: skipped",
						"changesets: success",
						"after: success",
						"collect: success",
					],
					run.main.stdout + run.main.stderr,
				);
				assert.deepStrictEqual(
					report?.moves.map((move) => move.name),
					[PLUGIN, DEP],
				);
				assert.isUndefined(report?.notes, "the hooks were replayed");
				assert.isTrue(asked.includes(DEP), "the registry on this machine was asked");

				assert.deepStrictEqual(
					uploads.map((upload) => upload.name),
					["changes-1"],
				);
				const zip = `${temp}/uploaded.zip`;
				writeFileSync(zip, uploads[0]?.bytes ?? "");
				const document = Schema.decodeUnknownSync(ChangesDocument)(
					JSON.parse(execFileSync("unzip", ["-p", zip, CHANGES_FILE], { encoding: "utf8" })),
				);
				const files = new Map(document.files.map((file) => [file.path, "content" in file ? file.content : undefined]));
				const changeset = [...files.keys()].find((path) => path.startsWith(".changeset/"));
				assert.deepStrictEqual(
					[...files.keys()],
					[changeset as string, "noted.txt", "packages/a/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"],
				);
				// The catalog the plugin serves moved with it, which only a replay of both versions can say.
				assert.include(files.get(changeset as string) as string, CATALOG_DEP);
				assert.include(files.get(changeset as string) as string, "1.1.0");
				assert.include(files.get("pnpm-lock.yaml") as string, "1.1.0");
				assert.strictEqual(document.commit, sha);
				assert.notInclude(run.main.stdout.replaceAll(/^::add-mask::.*$/gmu, ""), "ghp_UPDATE_BUNDLE_TOKEN_1");
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
		TIMEOUT,
	);
});
