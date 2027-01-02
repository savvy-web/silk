/**
 * Proves the carrier pattern from OUTSIDE the workspace: a scratch project
 * whose only direct dependency is a packed `@savvy-web/silk` tarball ends up
 * with `node_modules/.bin/savvy` and `node_modules/.bin/savvy-mcp`, and both
 * run — under every package manager available (pnpm, npm, bun), with no
 * hoisting help of any kind (no `publicHoistPattern`, no `.npmrc`, no pnpm
 * config dependency).
 *
 * @remarks
 * `PackedInstall.run` (`@effected/workspaces/testing`) does the packing and
 * installing: it packs silk and its runtime workspace closure, installs the
 * silk tarball into one scratch consumer per available manager, steers the
 * closure to its local tarballs through each manager's own override field,
 * and checks both bins are present and executable. The companions are
 * unpublished at the versions on this branch, which is what the overrides
 * are for; everything else (`effect`, the `@effected` kit, the peers) comes
 * from the registry, so these tests need the network and are slow. They live
 * in `@e2e/silk` so the root config serialises them.
 *
 * A second, pnpm-only consumer proves the Cloudflare library installs: beside silk it takes the Cloudflare tools
 * at the exact versions the `cloudflare` catalog serves, each the floor of the range the published silk asks for,
 * builds a made-up Worker with the real `cf build`, and holds the output to the packed `savvy cloudflare check`.
 * The consumers of the first run take no tools, and prove silk needs none.
 *
 * Packing uses the default source, each package's `dist/prod/npm/pkg`: the
 * published artifact, whose manifest `effected package build` has already
 * resolved from `workspace:*` / `catalog:` to concrete versions. The root
 * vitest setup builds silk's closure before the suite runs.
 *
 * The front ends declare the carrier's bin names too (`@savvy-web/cli` has
 * `savvy`, `@savvy-web/mcp` has `savvy-mcp`) — a deliberate choice, so the
 * run passes `allowSharedBins: true`. Under a flat layout (npm, bun) the
 * `.bin` slot may go to a front end's own bin, which carries no
 * `via @savvy-web/silk` suffix. So the test proves two things per manager:
 * what a user typing the bin name gets (`runBin`, with `binProvenance`
 * recording who owns the slot) and the carrier's own shim
 * (`runCarrierBin` / `carrierCommand`), which must name silk everywhere.
 *
 * @module-tag e2e
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { McpProbe } from "@effected/mcp-kit/testing";
import { WorkspaceCatalogs, Workspaces } from "@effected/workspaces";
import type { InstalledConsumer, PackedInstallOptions } from "@effected/workspaces/testing";
import { PackedInstall } from "@effected/workspaces/testing";
import { Duration, Effect, FileSystem, Layer, Option, Redacted } from "effect";

/** Monorepo root, walked up from this harness package. */
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");

const CARRIER = "@savvy-web/silk";

/** What `closure: "auto"` must plan: the carrier first, then its runtime workspace closure. */
const EXPECTED_CLOSURE = [
	"@savvy-web/cli",
	"@savvy-web/mcp",
	"@savvy-web/silk",
	"@savvy-web/silk-core",
	"@savvy-web/silk-engine",
];

/** The three packages silk declares as exact-pinned regular `dependencies`. */
const PINNED = ["@savvy-web/cli", "@savvy-web/mcp", "@savvy-web/silk-engine"] as const;

/**
 * Imports every module silk exports from the consumer root, and prints their specifiers. It then calls the two
 * functions changesets takes from the id in `.changeset/config.json`.
 */
const ENTRIES_SCRIPT = [
	'import { createRequire } from "node:module";',
	'const { exports } = createRequire(process.cwd() + "/")("@savvy-web/silk/package.json");',
	'const entries = Object.entries(exports).filter(([, to]) => to.import).map(([key]) => "@savvy-web/silk" + key.slice(1));',
	"for (const entry of entries) await import(entry);",
	'const m = await import("@savvy-web/silk/changelog");',
	"const changelog = [typeof m.default.getReleaseLine, typeof m.default.getDependencyReleaseLine];",
	'const { contract } = await import("@savvy-web/silk/cloudflare");',
	"process.stdout.write(JSON.stringify({ entries: entries.sort(), changelog, contract: typeof contract }));",
].join("\n");

const JS_ENTRIES = [
	"@savvy-web/silk/changelog",
	"@savvy-web/silk/changesets/changelog",
	"@savvy-web/silk/changesets/markdownlint",
	"@savvy-web/silk/cloudflare",
	"@savvy-web/silk/commitlint",
	"@savvy-web/silk/lint",
];

/** The Cloudflare tools silk names as optional peers. */
const CLOUDFLARE_TOOLS = [
	"@cloudflare/config",
	"@cloudflare/vite-plugin",
	"@cloudflare/vitest-plugin",
	"@cloudflare/workers-types",
	"cf",
	"wrangler",
];

/** The directory `name` resolves to from the package in `from`, walking up `node_modules` as Node does. */
const installed = (from: string, name: string): string | undefined => {
	for (let dir = realpathSync(from); ; dir = dirname(dir)) {
		if (existsSync(join(dir, "node_modules", name, "package.json"))) return join(dir, "node_modules", name);
		if (dir === dirname(dir)) return undefined;
	}
};

/** The environment the install ran under, without the workspace's loader. */
const consumerEnv = (consumer: InstalledConsumer): Record<string, string> => ({
	...(consumer.env === undefined ? {} : Redacted.value(consumer.env)),
	NO_COLOR: "1",
});

/** Which package may own each `.bin` slot: the carrier, or the front end that shares the name. */
const SLOT_OWNERS: Record<string, ReadonlyArray<string>> = {
	savvy: [CARRIER, "@savvy-web/cli"],
	"savvy-mcp": [CARRIER, "@savvy-web/mcp"],
};

const BIN_TIMEOUT = "30 seconds";

/** For a synchronous child: it blocks the event loop, so no test timeout can fire while it hangs. */
const SYNC_CHILD = { timeout: 60_000, killSignal: "SIGKILL" } as const;

// PackedInstall is POSIX-only (it fails UnsupportedPlatform elsewhere).
const RUNNABLE = process.platform !== "win32";

const Live = Workspaces.layer({ cwd: REPO_ROOT }).pipe(Layer.provideMerge(NodeServices.layer));

/** ONE options object: `closure` plans with it, `run` installs with it. */
const RUN: PackedInstallOptions = {
	carrier: CARRIER,
	closure: "auto",
	managers: ["pnpm", "npm", "bun"],
	bins: ["savvy", "savvy-mcp"],
	allowSharedBins: true,
	env: process.env,
	// A manager missing from PATH is skipped and logged, never a failure: CI
	// provisions pnpm and npm, not necessarily bun.
	require: "any",
	installTimeout: "4 minutes",
	packTimeout: "1 minute",
};

// Module evaluation, before describe runs: vitest fixes a test's timeout when
// it is declared, so the closure is planned here with the run's own planner.
const PACKED = RUNNABLE
	? await Effect.runPromise(PackedInstall.closure(RUN.carrier, RUN).pipe(Effect.provide(Live)))
	: [];

// Each consumer: two runBins and two MCP probes, at BIN_TIMEOUT each, plus headroom.
const BUDGET = PackedInstall.timeoutBudget({
	managers: RUN.managers,
	installTimeout: RUN.installTimeout,
	packTimeout: RUN.packTimeout,
	packages: PACKED,
	perConsumer: "3 minutes",
});

/**
 * Layered over the install's scrubbed environment for every bin. The two
 * project-dir variables are removed so an agent session's own
 * `CLAUDE_PROJECT_DIR` cannot root the MCP server outside the consumer.
 */
const BIN_ENV = { NO_COLOR: "1", CLAUDE_PROJECT_DIR: undefined, SAVVY_MCP_PROJECT_DIR: undefined };

const readVersion = (dir: string): string =>
	(JSON.parse(readFileSync(join(REPO_ROOT, dir, "package.json"), "utf8")) as { version: string }).version;

/** Source versions: `pnpm pack` publishes each package at its source `version`. */
const SOURCE_VERSIONS: Record<(typeof PINNED)[number], string> = {
	"@savvy-web/cli": readVersion("packages/cli"),
	"@savvy-web/mcp": readVersion("packages/mcp"),
	"@savvy-web/silk-engine": readVersion("packages/engine"),
};
const SILK_VERSION = readVersion("packages/silk");

/** The published silk's peers: what a consumer is asked for, with every `catalog:` resolved. */
const publishedPeers = () =>
	JSON.parse(readFileSync(join(REPO_ROOT, "packages/silk/dist/prod/npm/pkg/package.json"), "utf8")) as {
		readonly peerDependencies: Record<string, string>;
		readonly peerDependenciesMeta: Record<string, { readonly optional?: boolean }>;
	};

/** The tools the Cloudflare consumer takes: the two the library's users name, and the dev server `cf build` runs. */
const APP_TOOLS = ["cf", "@cloudflare/config", "wrangler"];

const CLOUDFLARE_BUDGET = PackedInstall.timeoutBudget({
	managers: ["pnpm"],
	installTimeout: RUN.installTimeout,
	packTimeout: RUN.packTimeout,
	packages: PACKED,
	perConsumer: "3 minutes",
});

/** What the Cloudflare project holds: a contract file, one Worker and the environment's two outputs. */
const PROJECT: Record<string, string> = {
	"cloudflare.contract.jsonc": '{\n\t// A made-up repository.\n\t"prefix": "shop"\n}\n',
	"bindings.json": JSON.stringify({
		orders: { d1: { DB: { id: "11111111-1111-4111-8111-111111111111", name: "shop-orders-db-staging" } } },
	}),
	"hostnames.json": JSON.stringify({ orders: "staging-orders.example.com" }),
	// `cf build` takes its dev server from the app's own package.json.
	"apps/orders/package.json": JSON.stringify({
		name: "orders",
		private: true,
		type: "module",
		devDependencies: { wrangler: "*" },
	}),
	"apps/orders/src/index.ts": 'export default { fetch: () => new Response("orders") };\n',
	"apps/orders/cloudflare.config.ts": `import { bindings, defineConfig, defineWorker } from "@cloudflare/config";
import { contract } from "@savvy-web/silk/cloudflare";

export default defineConfig((ctx) => {
	const app = contract({ app: "orders", mode: ctx.mode });
	return {
		worker: defineWorker({
			name: app.name,
			entrypoint: "./src/index.ts",
			compatibilityDate: "2026-09-01",
			workersDev: false,
			previewUrls: false,
			domains: app.hostname ? [app.hostname] : [],
			env: { DB: bindings.d1(app.d1("DB", { required: true })) },
		}),
	};
});
`,
};

interface ServerInfo {
	readonly serverInfo: { readonly name: string; readonly version: string };
}

const CARRIER_SUFFIX = ` via @savvy-web/silk ${SILK_VERSION}`;

describe.skipIf(!RUNNABLE)("silk packed install outside the workspace", () => {
	it.live(
		"packs the closure and runs both carrier bins under every available manager",
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const result = yield* PackedInstall.run(RUN);
				if (result.unavailable.length > 0) {
					yield* Effect.logWarning(`packed-install: skipped unavailable managers: ${result.unavailable.join(", ")}`);
				}

				// The planned closure is exactly what the run packed, and it is the
				// carrier plus the five packages its exact pins reach.
				assert.deepStrictEqual(Object.keys(result.tarballs), [...PACKED]);
				assert.strictEqual(PACKED[0], CARRIER);
				assert.deepStrictEqual([...PACKED].sort(), EXPECTED_CLOSURE);
				assert.isAbove(result.consumers.length, 0);

				for (const consumer of result.consumers) {
					const pm = consumer.manager;

					// The consumer carries no hoisting configuration of any kind: the
					// only settings the kit writes are overrides and the manager pin.
					const entries = yield* fs.readDirectory(consumer.directory);
					assert.notInclude(entries, ".npmrc", `${pm}: no .npmrc`);
					const config: Array<string> = [];
					for (const file of ["package.json", "pnpm-workspace.yaml"]) {
						if (entries.includes(file)) config.push(yield* fs.readFileString(join(consumer.directory, file)));
					}
					for (const forbidden of [
						"publicHoistPattern",
						"public-hoist-pattern",
						"hoistPattern",
						"configDependencies",
						"shamefully",
					]) {
						assert.notInclude(config.join("\n"), forbidden, `${pm}: no ${forbidden} in the consumer config`);
					}
					assert.isFalse(
						yield* fs.exists(join(consumer.directory, "node_modules", "@savvy-web", "pnpm-plugin-silk")),
						`${pm}: no pnpm-plugin-silk installed`,
					);

					// The installed carrier exact-pins its companions to the versions packed
					// beside it, and owns both bin names.
					const silk = JSON.parse(
						yield* fs.readFileString(join(consumer.directory, "node_modules", "@savvy-web", "silk", "package.json")),
					) as { readonly dependencies: Record<string, string>; readonly bin: unknown };
					for (const name of PINNED) {
						assert.strictEqual(silk.dependencies[name], SOURCE_VERSIONS[name], `${pm}: ${name} pin`);
					}
					assert.deepStrictEqual(silk.bin, { savvy: "bin/savvy.js", "savvy-mcp": "bin/savvy-mcp.js" });

					for (const bin of ["savvy", "savvy-mcp"]) {
						// Who owns the `.bin` slot. `undefined` is pnpm's shell shim; its
						// isolated layout links only the consumer's direct dependency.
						const provenance = yield* consumer.binProvenance(bin);
						if (provenance !== undefined) {
							assert.include(SLOT_OWNERS[bin], provenance.package, `${pm}: ${bin} slot owner`);
						}
						yield* Effect.logInfo(`packed-install: ${pm} ${bin} -> ${provenance?.package ?? "shim"}`);
					}

					// What a user typing `savvy` gets: some package's bin, exit 0.
					const typed = yield* consumer.runBin("savvy", ["--version"], { env: BIN_ENV, timeout: BIN_TIMEOUT });
					assert.strictEqual(typed.exitCode, 0, `${pm}: savvy --version\n${typed.stderr}`);
					assert.match(typed.stdout.trim(), /^savvy v\d+\.\d+\.\d+/, pm);

					// The carrier's own shim, whichever package took the slot.
					const own = yield* consumer.runCarrierBin("savvy", ["--version"], { env: BIN_ENV, timeout: BIN_TIMEOUT });
					assert.strictEqual(own.exitCode, 0, `${pm}: carrier savvy --version\n${own.stderr}`);
					assert.match(own.stdout.trim(), /^savvy v\d+\.\d+\.\d+ via @savvy-web\/silk \d+\.\d+\.\d+$/, pm);
					assert.isTrue(own.stdout.trim().endsWith(CARRIER_SUFFIX), `${pm}: ${own.stdout}`);

					// These consumers take no Cloudflare tool: silk asks for each only as an optional peer, so no manager
					// installs one, and every module silk exports still loads from the consumer root. A consumer's node
					// has no workspace loader, so the workspace's NODE_OPTIONS (--import=tsx) is dropped.
					const silkDir = join(consumer.directory, "node_modules", "@savvy-web", "silk");
					assert.deepStrictEqual(
						CLOUDFLARE_TOOLS.filter((name) => installed(silkDir, name) !== undefined),
						[],
						`${pm}: no Cloudflare tool installed`,
					);
					assert.isDefined(installed(silkDir, "effect"), `${pm}: the resolver finds what is installed`);
					const loaded = yield* Effect.sync(() =>
						execFileSync("node", ["--input-type=module", "-e", ENTRIES_SCRIPT], {
							cwd: consumer.directory,
							env: consumerEnv(consumer),
							encoding: "utf8",
							...SYNC_CHILD,
						}),
					);
					assert.deepStrictEqual(
						JSON.parse(loaded),
						{ entries: JS_ENTRIES, changelog: ["function", "function"], contract: "function" },
						`${pm}: silk's modules`,
					);
					if (pm === "pnpm") {
						// Exits non-zero, and so throws, on an unmet or missing peer.
						const peers = yield* Effect.sync(() =>
							execFileSync("pnpm", ["peers", "check"], {
								cwd: consumer.directory,
								env: consumerEnv(consumer),
								encoding: "utf8",
								...SYNC_CHILD,
							}),
						);
						assert.include(peers, "No peer dependency issues found");
					}

					// What a user's MCP client launching `savvy-mcp` gets.
					const typedMcp = yield* McpProbe.initialize(consumer.command("savvy-mcp", [], { env: BIN_ENV })).pipe(
						Effect.timeout(BIN_TIMEOUT),
					);
					assert.isUndefined(typedMcp.response.error, `${pm}: savvy-mcp initialize`);
					assert.strictEqual(typedMcp.stderr, "", `${pm}: savvy-mcp stderr`);
					assert.strictEqual(typedMcp.exitCode, 0, `${pm}: savvy-mcp exit code`);

					// The carrier's own MCP shim names silk as its distribution.
					const ownMcp = yield* McpProbe.initialize(
						yield* consumer.carrierCommand("savvy-mcp", [], { env: BIN_ENV }),
					).pipe(Effect.timeout(BIN_TIMEOUT));
					assert.isUndefined(ownMcp.response.error, `${pm}: carrier savvy-mcp initialize`);
					const info = ownMcp.response.result as ServerInfo;
					assert.strictEqual(info.serverInfo.name, "savvy-mcp");
					assert.match(info.serverInfo.version, /^\d+\.\d+\.\d+ via @savvy-web\/silk \d+\.\d+\.\d+$/, pm);
					assert.isTrue(info.serverInfo.version.endsWith(CARRIER_SUFFIX), `${pm}: ${info.serverInfo.version}`);
					assert.strictEqual(ownMcp.stderr, "", `${pm}: carrier savvy-mcp stderr`);
					assert.strictEqual(ownMcp.exitCode, 0, `${pm}: carrier savvy-mcp exit code`);
				}
			}).pipe(Effect.scoped, Effect.timeout(BUDGET), Effect.provide(Live)),
		// vitest's own guard a minute above the Effect's, so a named PackedInstallError fires first.
		Duration.toMillis(BUDGET) + 60_000,
	);

	it.live(
		"builds a Worker with the packed library and passes it through the packed check",
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const published = publishedPeers();
				for (const name of CLOUDFLARE_TOOLS) {
					assert.match(published.peerDependencies[name] ?? "", /^\^\d+\.\d+\.\d+$/, `${name}: a range`);
					assert.deepStrictEqual(published.peerDependenciesMeta[name], { optional: true }, name);
				}
				const catalogs = yield* WorkspaceCatalogs;
				const pins: Record<string, string> = {};
				for (const name of APP_TOOLS) {
					const pin = Option.getOrThrow(yield* catalogs.resolveSpecifier(name, "catalog:cloudflare"));
					assert.match(pin, /^\d+\.\d+\.\d+$/, `${name}: an exact pin`);
					pins[name] = pin;
				}
				const result = yield* PackedInstall.run({
					...RUN,
					managers: ["pnpm"],
					bins: ["savvy"],
					consumerDependencies: pins,
				});
				const consumer = result.consumers[0];
				if (consumer === undefined) return yield* Effect.die("packed-install: pnpm is not available");
				const root = consumer.directory;
				const app = join(root, "apps", "orders");

				for (const [file, content] of Object.entries(PROJECT)) {
					yield* fs.makeDirectory(dirname(join(root, file)), { recursive: true });
					yield* fs.writeFileString(join(root, file), content);
				}
				// The consumer is one package, so the app is not installed as a workspace member: link its dev server.
				yield* fs.makeDirectory(join(app, "node_modules"));
				yield* fs.symlink(join(root, "node_modules", "wrangler"), join(app, "node_modules", "wrangler"));

				// No Cloudflare credential reaches the build: no token or account variable, and an empty home
				// directory, so there is no stored login either.
				const env = {
					...BIN_ENV,
					...Object.fromEntries(
						Object.keys(process.env)
							.filter((name) => /^(CF|CLOUDFLARE|WRANGLER)_/.test(name))
							.map((name) => [name, undefined]),
					),
					HOME: join(root, "home"),
					XDG_CONFIG_HOME: join(root, "home"),
					DO_NOT_TRACK: "1",
					CF_SEND_TELEMETRY: "false",
					WRANGLER_SEND_METRICS: "false",
				};
				const built = yield* consumer.runBin("cf", ["build", "--mode", "staging"], {
					cwd: app,
					env: {
						...env,
						APP_BINDINGS: join(root, "bindings.json"),
						APP_HOSTNAMES: join(root, "hostnames.json"),
					},
					timeout: "2 minutes",
				});
				assert.strictEqual(built.exitCode, 0, `cf build\n${built.stdout}\n${built.stderr}`);

				const workerConfig = join(".cloudflare", "output", "v1", "workers", "default", "worker.config.json");
				const worker = JSON.parse(yield* fs.readFileString(join(app, workerConfig))) as { readonly name: string };
				assert.strictEqual(worker.name, "shop-orders-staging");

				/** The packed check on a directory that holds only the build output, as a deploy job has it. */
				const check = (directory: string) =>
					consumer.runCarrierBin(
						"savvy",
						[
							...["cloudflare", "check", "--prefix", "shop", "--app", "orders", "--siblings", "orders"],
							...["--environment", "staging", "--bindings", "bindings.json", "--hostnames", "hostnames.json"],
							...["--root", directory],
						],
						{ env, timeout: BIN_TIMEOUT },
					);
				for (const directory of ["deploy", "changed"]) {
					yield* fs.makeDirectory(join(root, directory, ".cloudflare"), { recursive: true });
					yield* fs.copy(join(app, ".cloudflare", "output"), join(root, directory, ".cloudflare", "output"));
				}
				const passed = yield* check("deploy");
				assert.strictEqual(passed.exitCode, 0, `savvy cloudflare check\n${passed.stdout}\n${passed.stderr}`);
				assert.strictEqual(passed.stdout.trim(), "orders: the build output passes for staging");

				// The same output under production's name is refused, so the pass above was a judgement.
				yield* fs.writeFileString(
					join(root, "changed", workerConfig),
					JSON.stringify({ ...worker, name: "shop-orders" }),
				);
				const refused = yield* check("changed");
				assert.strictEqual(refused.exitCode, 1, refused.stdout);
				assert.include(refused.stdout, "worker.config.json: name must be shop-orders-staging");
			}).pipe(Effect.scoped, Effect.timeout(CLOUDFLARE_BUDGET), Effect.provide(Live)),
		Duration.toMillis(CLOUDFLARE_BUDGET) + 60_000,
	);
});
