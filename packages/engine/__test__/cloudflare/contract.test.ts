import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, expectTypeOf, it } from "@effect/vitest";
import { CloudflareContractError, quoted } from "@savvy-web/silk-core/cloudflare";
import { Effect } from "effect";
import { afterAll } from "vitest";
import { localDatabaseId, localStoreId } from "../../src/cloudflare/contract.js";
import { CONTRACT_FILE } from "../../src/cloudflare/contract-path.js";
import { contract, readContract } from "../../src/cloudflare/index.js";

// Real temporary directories: `contract()` is synchronous and reads with `node:fs`, so no in-memory volume reaches it.
const directory = mkdtempSync(join(tmpdir(), "contract-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const write = (name: string, text: string) => {
	const path = join(directory, name);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
	return path;
};
const file = (name: string, value: unknown) => write(name, JSON.stringify(value));

const listed = {
	prefix: "shop",
	external: [
		{
			app: "orders",
			binding: "LEDGER",
			production: { worker: "vault-api", entrypoint: "LedgerRpc" },
			staging: { worker: "vault-api", entrypoint: "StagingLedgerRpc" },
		},
		{
			app: "invoices",
			binding: "LEDGER",
			production: { worker: "vault-api" },
			staging: { worker: "vault-api-next" },
			preview: "staging",
		},
	],
	isolated: ["console"],
};
const contractFile = file(CONTRACT_FILE, listed);

const id = "11111111-2222-3333-4444-555555555555";
const store = "a".repeat(32);
const kvId = "b".repeat(32);
const staging = file("staging.json", {
	orders: {
		d1: { DB: { id, name: "shop-orders-staging" } },
		secrets: { API_KEY: { store_id: store, name: "SHOP_API_KEY_STAGING" } },
		kv: { CACHE: { id: kvId } },
		rate_limits: { LIMIT: { namespace_id: "4711" } },
		r2: { FILES: { name: "shop-files-staging" } },
	},
	invoices: { queues: { JOBS: "shop-invoices-staging" } },
});
const production = file("production.json", { orders: {}, invoices: {} });
const names = file("hostnames.json", { orders: "staging.example.com" });
const both = file("both.json", { orders: "staging.example.com", invoices: "staging-invoices.example.com" });

const on = (app: string, mode: string | undefined, environment: Record<string, string | undefined> = {}) =>
	contract({
		app,
		mode,
		file: contractFile,
		environment: mode ? { APP_HOSTNAMES: names, ...environment } : environment,
	});

const inStaging = (app = "orders") => on(app, "staging", { APP_BINDINGS: staging });
const inProduction = (app = "orders") => on(app, "production", { APP_BINDINGS: production });
const inPreview = (app = "orders", bindings = staging) =>
	on(app, "preview", { APP_BINDINGS: bindings, APP_PULL_REQUEST: "12" });
const locally = (app = "orders") => on(app, undefined);

describe("names and targets", () => {
	it("takes its name from the file's prefix and the directory, and its resources from the bindings output", () => {
		const app = inStaging();
		assert.strictEqual(app.name, "shop-orders-staging");
		assert.deepStrictEqual(app.target, { environment: "staging" });
		assert.deepStrictEqual(app.d1("DB", { required: true }), { id, name: "shop-orders-staging" });
		assert.strictEqual(app.sibling("invoices"), "shop-invoices-staging");
		assert.strictEqual(app.consumes, true);
		assert.strictEqual(inStaging("invoices").queue("JOBS", { required: true }), "shop-invoices-staging");
	});

	it("gives production the bare name", () => {
		assert.strictEqual(inProduction().name, "shop-orders");
	});

	it("names a preview for its pull request, runs it on staging's bindings and consumes nothing", () => {
		const app = inPreview("invoices");
		assert.strictEqual(app.name, "shop-invoices-pr-12");
		assert.strictEqual(app.sibling("orders"), "shop-orders-pr-12");
		assert.strictEqual(app.queue("JOBS", { required: true }), "shop-invoices-staging");
		assert.strictEqual(app.consumes, false);
		expect(() => inPreview("invoices", production).queue("JOBS", { required: true })).toThrow(
			/preview \(on staging's bindings\)/,
		);
	});

	it("needs a preview's pull request number", () => {
		for (const number of [undefined, "", "0", "seven", "1e3", "12345678"]) {
			expect(() => on("orders", "preview", { APP_BINDINGS: staging, APP_PULL_REQUEST: number })).toThrow(
				/APP_PULL_REQUEST/,
			);
		}
	});

	it("needs the bindings file for a deployed mode, and refuses an unknown mode", () => {
		expect(() => on("orders", "staging")).toThrow(/mode staging needs APP_BINDINGS.*tofu\/staging/);
		expect(() => on("orders", "development")).toThrow(/mode must be.*"development"/);
		expect(() => on("orders", "staging", { APP_BINDINGS: join(directory, "none.json") })).toThrow(
			/APP_BINDINGS names .*none\.json, which is not a readable JSON file/,
		);
		expect(() => on("orders", "staging", { APP_BINDINGS: file("old.json", { orders: { d1: { DB: id } } }) })).toThrow(
			/bindings/,
		);
		expect(() => on("orders", "staging", { APP_BINDINGS: staging, APP_HOSTNAMES: write("no.json", "{") })).toThrow(
			/APP_HOSTNAMES names .*no\.json, which is not a readable JSON file/,
		);
	});

	it("reads the process's environment when none is passed", () => {
		const before = process.env.APP_PULL_REQUEST;
		process.env.APP_PULL_REQUEST = "x";
		try {
			expect(() => contract({ app: "orders", mode: "preview", file: contractFile })).toThrow(/APP_PULL_REQUEST/);
		} finally {
			if (before === undefined) delete process.env.APP_PULL_REQUEST;
			else process.env.APP_PULL_REQUEST = before;
		}
	});

	it("holds its own name and a sibling's to the naming rules", () => {
		expect(() => locally("orders-staging")).toThrow(/ends as a target's suffix/);
		expect(() => locally("Orders")).toThrow(/lower-case/);
		expect(() => locally().sibling("invoices-pr-3")).toThrow(/ends as a target's suffix/);
		expect(() => locally().sibling("../invoices")).toThrow(/lower-case/);
	});
});

describe("bindings", () => {
	it("is undefined for an optional binding the environment lacks", () => {
		const app = inProduction();
		assert.isUndefined(app.d1("DB", { required: false }));
		assert.isUndefined(inProduction("invoices").queue("JOBS", { required: false }));
		assert.isUndefined(app.secret("API_KEY", { required: false }));
		assert.isUndefined(app.kv("CACHE", { required: false }));
		assert.isUndefined(app.rateLimit("LIMIT", { required: false }));
		assert.isUndefined(app.r2("FILES", { required: false }));
	});

	it("fails for a required binding the environment lacks, naming the app, the binding and the environment", () => {
		expect(() => inProduction("invoices").queue("JOBS", { required: true })).toThrow(
			"invoices cannot deploy to production: production does not provide the required binding JOBS (queues). " +
				"Declare it in tofu/production, or mark it optional in apps/invoices/cloudflare.config.ts.",
		);
		const app = inProduction();
		expect(() => app.d1("DB", { required: true })).toThrow(/orders cannot deploy to production.*DB \(d1\)/);
		expect(() => app.secret("API_KEY", { required: true })).toThrow(/API_KEY \(secrets\)/);
		expect(() => app.kv("CACHE", { required: true })).toThrow(/CACHE \(kv\).*tofu\/production/);
		expect(() => app.rateLimit("LIMIT", { required: true })).toThrow(/LIMIT \(rate_limits\)/);
		expect(() => app.r2("FILES", { required: true })).toThrow(/FILES \(r2\)/);
		expect(() => inStaging().r2("OTHER", { required: true })).toThrow(/cannot deploy to staging.*OTHER \(r2\)/);
		expect(() => inPreview("orders", production).secret("API_KEY", { required: true })).toThrow(
			/preview \(on staging's bindings\)/,
		);
	});

	it("never provides a binding named for a built-in property", () => {
		const app = inStaging();
		assert.isUndefined(app.d1("constructor", { required: false }));
		assert.isUndefined(app.queue("toString", { required: false }));
		assert.isUndefined(app.secret("constructor", { required: false }));
	});

	it("gives what staging provides, in a preview too", () => {
		for (const app of [inStaging(), inPreview()]) {
			assert.deepStrictEqual(app.secret("API_KEY", { required: true }), {
				storeId: store,
				secretName: "SHOP_API_KEY_STAGING",
			});
			assert.isUndefined(app.secret("OTHER", { required: false }));
			assert.deepStrictEqual(app.kv("CACHE", { required: true }), { id: kvId });
			assert.deepStrictEqual(app.rateLimit("LIMIT", { required: true }), { namespace: "4711" });
			assert.deepStrictEqual(app.r2("FILES", { required: true }), { name: "shop-files-staging" });
		}
	});

	it("is typed as never undefined when required", () => {
		const app = locally();
		expectTypeOf(app.d1("DB", { required: true })).toEqualTypeOf<{ id?: string; name: string }>();
		expectTypeOf(app.queue("JOBS", { required: true })).toEqualTypeOf<string>();
		expectTypeOf(app.secret("API_KEY", { required: true })).toEqualTypeOf<{ storeId: string; secretName: string }>();
		expectTypeOf(app.kv("CACHE", { required: true })).toEqualTypeOf<{ id: string }>();
		expectTypeOf(app.rateLimit("LIMIT", { required: true })).toEqualTypeOf<{ namespace: string }>();
		expectTypeOf(app.r2("FILES", { required: true })).toEqualTypeOf<{ name: string }>();
		expectTypeOf(app.queue("JOBS", { required: false })).toEqualTypeOf<string | undefined>();
		const required: boolean = Math.random() < 2;
		expectTypeOf(app.queue("JOBS", { required })).toEqualTypeOf<string | undefined>();
	});
});

describe("hostnames and routes", () => {
	it("makes a preview's route from staging's hostname with its pull request in place of staging", () => {
		const preview = (app: string) =>
			on(app, "preview", { APP_BINDINGS: staging, APP_HOSTNAMES: both, APP_PULL_REQUEST: "12" });
		assert.deepStrictEqual(preview("orders").route, { pattern: "pr-12.example.com/*", zone: "example.com" });
		assert.deepStrictEqual(preview("invoices").route, {
			pattern: "pr-12-invoices.example.com/*",
			zone: "example.com",
		});
		assert.isUndefined(inPreview("invoices").route);
		assert.isUndefined(inStaging().route);
		assert.isUndefined(locally().route);
		expect(() =>
			contract({
				app: "orders",
				mode: "preview",
				file: contractFile,
				environment: { APP_BINDINGS: staging, APP_PULL_REQUEST: "12" },
			}),
		).toThrow(/APP_HOSTNAMES/);
		const odd = file("odd.json", { orders: "orders.example.com" });
		expect(() =>
			on("orders", "preview", { APP_BINDINGS: staging, APP_HOSTNAMES: odd, APP_PULL_REQUEST: "12" }),
		).toThrow(/staging/);
	});

	it("takes production's and staging's hostname from the hostnames output; a preview and local have none", () => {
		assert.strictEqual(inStaging().hostname, "staging.example.com");
		assert.isUndefined(inStaging("invoices").hostname);
		assert.isUndefined(inPreview().hostname);
		assert.isUndefined(locally().hostname);
		expect(() =>
			contract({ app: "orders", mode: "staging", file: contractFile, environment: { APP_BINDINGS: staging } }),
		).toThrow(/APP_HOSTNAMES/);
		const bad = file("bad.json", { orders: "Not A Host" });
		expect(() => on("orders", "staging", { APP_BINDINGS: staging, APP_HOSTNAMES: bad })).toThrow(/hostnames/);
	});

	it("runs schedules everywhere but in a preview", () => {
		assert.strictEqual(inPreview().schedules, false);
		assert.strictEqual(inStaging().schedules, true);
		assert.strictEqual(inProduction().schedules, true);
		assert.strictEqual(locally().schedules, true);
	});
});

describe("local development", () => {
	it("gives every binding a local name, with no id from anywhere and no bindings file", () => {
		const app = locally();
		assert.strictEqual(app.name, "shop-orders-local");
		assert.strictEqual(app.sibling("invoices"), "shop-invoices-local");
		const database = app.d1("STOCK_LOG", { required: true });
		assert.strictEqual(database.name, "shop-orders-stock-log-local");
		// A stable id in the form of a database id, so migrations and the dev server name the same simulated database.
		assert.match(database.id ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
		assert.strictEqual(database.id, locally().d1("STOCK_LOG", { required: true }).id);
		assert.notStrictEqual(database.id, app.d1("DB", { required: true }).id);
		assert.strictEqual(locally("invoices").queue("JOBS", { required: true }), "shop-invoices-jobs-local");
		assert.deepStrictEqual(app.r2("FILES", { required: true }), { name: "shop-orders-files-local" });
	});

	it("makes a local database id from the database's name alone", () => {
		assert.strictEqual(localDatabaseId("shop-orders-db-local"), localDatabaseId("shop-orders-db-local"));
		assert.notStrictEqual(localDatabaseId("shop-orders-db-local"), localDatabaseId("shop-invoices-db-local"));
		assert.strictEqual(locally().d1("DB", { required: true }).id, localDatabaseId("shop-orders-db-local"));
	});

	it("simulates a secret: a stable store id and the binding's local name, upper-cased", () => {
		const app = locally();
		const secret = app.secret("API_KEY", { required: true });
		assert.strictEqual(secret.secretName, "SHOP_ORDERS_API_KEY_LOCAL");
		assert.match(secret.storeId, /^[0-9a-f]{32}$/);
		assert.strictEqual(secret.storeId, localStoreId("shop-orders-api-key-local"));
		assert.strictEqual(secret.storeId, locally().secret("API_KEY", { required: true }).storeId);
		assert.notStrictEqual(secret.storeId, app.secret("OTHER", { required: true }).storeId);
	});

	it("keeps local kv ids stable across calls", () => {
		const first = locally().kv("CACHE", { required: true });
		assert.deepStrictEqual(locally().kv("CACHE", { required: true }), first);
		assert.match(first.id, /^[0-9a-f]{32}$/);
	});

	// Two that shared a namespace would share a simulated count.
	it("gives each local rate limit its own namespace, stable across calls", () => {
		const namespace = (binding: string) => locally().rateLimit(binding, { required: true }).namespace;
		assert.match(namespace("LIMIT"), /^[1-9]\d{0,8}$/);
		assert.strictEqual(namespace("LIMIT"), namespace("LIMIT"));
		assert.notStrictEqual(namespace("LIMIT"), namespace("OTHER_LIMIT"));
	});
});

describe("external", () => {
	it("gives a listed app its environment's Worker and entrypoint, and a preview and local none", () => {
		assert.deepStrictEqual(inProduction().external("LEDGER"), { worker: "vault-api", exportName: "LedgerRpc" });
		assert.deepStrictEqual(inStaging().external("LEDGER"), { worker: "vault-api", exportName: "StagingLedgerRpc" });
		assert.isUndefined(inPreview().external("LEDGER"));
		assert.isUndefined(locally().external("LEDGER"));
	});

	it('gives a preview and local staging\'s when the entry holds "preview": "staging"', () => {
		for (const app of [inStaging("invoices"), inPreview("invoices"), locally("invoices")]) {
			assert.deepStrictEqual(app.external("LEDGER"), { worker: "vault-api-next" });
		}
		assert.deepStrictEqual(inProduction("invoices").external("LEDGER"), { worker: "vault-api" });
	});

	it("throws for a binding the file does not list for the app, naming the file", () => {
		for (const [app, binding] of [
			["orders", "OTHER"],
			["orders", "constructor"],
			["console", "LEDGER"],
		] as const) {
			for (const built of [inProduction(app), inPreview(app), locally(app)]) {
				expect(() => built.external(binding), `${app} ${binding}`).toThrow(
					`${contractFile} lists no Worker for ${app} to bind as ${binding}`,
				);
			}
		}
	});
});

describe("the contract file", () => {
	const roots = () => {
		const root = mkdtempSync(join(directory, "repo-"));
		mkdirSync(join(root, "apps", "orders", "src"), { recursive: true });
		writeFileSync(join(root, CONTRACT_FILE), JSON.stringify({ prefix: "shop" }));
		return root;
	};
	const from = <A>(cwd: string, body: () => A): A => {
		const before = process.cwd();
		process.chdir(cwd);
		try {
			return body();
		} finally {
			process.chdir(before);
		}
	};
	const name = () => contract({ app: "orders", mode: undefined }).name;

	it("is found at the root, from below it, and not past a nearer one", () => {
		const root = roots();
		assert.strictEqual(from(root, name), "shop-orders-local");
		assert.strictEqual(from(join(root, "apps", "orders"), name), "shop-orders-local");
		assert.strictEqual(from(join(root, "apps", "orders", "src"), name), "shop-orders-local");
		writeFileSync(join(root, "apps", CONTRACT_FILE), JSON.stringify({ prefix: "nearer" }));
		assert.strictEqual(from(join(root, "apps", "orders"), name), "nearer-orders-local");
		assert.strictEqual(from(root, name), "shop-orders-local");
	});

	it("is an error to find none, naming the file and where the search began", () => {
		const empty = mkdtempSync(join(tmpdir(), "no-contract-"));
		try {
			from(empty, () => {
				expect(name).toThrow(`no ${CONTRACT_FILE} at or above ${quoted(process.cwd())}`);
			});
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});

	it("reads the same contract with a BOM, CRLF, a comment and a trailing comma", () => {
		const text = `${String.fromCodePoint(0xfeff)}{\r\n\t// the shop\r\n\t"prefix": "shop",\r\n\t"isolated": ["console",],\r\n}\r\n`;
		const path = write("windows/cloudflare.contract.jsonc", text);
		assert.strictEqual(contract({ app: "orders", mode: undefined, file: path }).name, "shop-orders-local");
	});

	it("throws a plain message for a file that is missing or not the contract", () => {
		expect(() => contract({ app: "orders", mode: undefined, file: join(directory, "none.jsonc") })).toThrow(
			/none\.jsonc", which is not a readable file/,
		);
		const bad = write("bad.jsonc", '{ "prefix": "shop", "extra": 1 }');
		expect(() => contract({ app: "orders", mode: undefined, file: bad })).toThrow(/the contract file: extra/);
	});

	it.effect("is read as an effect with a typed error", () =>
		Effect.gen(function* () {
			const read = yield* readContract(contractFile);
			assert.strictEqual(read.prefix, "shop");
			assert.deepStrictEqual(read.isolated, ["console"]);

			const missing = yield* Effect.flip(readContract(join(directory, "none.jsonc")));
			assert.instanceOf(missing, CloudflareContractError);
			assert.match(missing.message, /none\.jsonc", which is not a readable file/);

			const bad = yield* Effect.flip(readContract(write("worse.jsonc", "{")));
			assert.instanceOf(bad, CloudflareContractError);
			assert.match(bad.message, /not valid JSONC/);
		}).pipe(Effect.provide(NodeServices.layer)),
	);
});
