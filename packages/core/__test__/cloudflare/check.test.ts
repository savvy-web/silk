import { describe, expect, it } from "@effect/vitest";
import type { CheckInput, Target } from "../../src/cloudflare/index.js";
import { CloudflareContract, checkOutput } from "../../src/cloudflare/index.js";

const id = "11111111-2222-3333-4444-555555555555";
const otherId = "7c9e4b1a-3f62-4d8e-a5b0-19c7e2d4f683";
const store = "0123456789abcdef0123456789abcdef";
const kvId = "fedcba9876543210fedcba9876543210";

const provided = {
	orders: {
		d1: { DB: { id, name: "shop-orders-staging" } },
		secrets: { API_KEY: { store_id: store, name: "SHOP_API_KEY_STAGING" } },
	},
	invoices: { queues: { MAIL: "shop-invoices-staging" } },
};

const hostnames = { orders: "staging.example.com", invoices: "staging-invoices.example.com" };

const on = (environment: "production" | "staging"): Target => ({ environment });
const preview = (pullRequest: number): Target => ({ environment: "preview", pullRequest });

const manifest = {
	type: "complete",
	mainModule: "index.js",
	modules: { "index.js": { type: "esm" }, "index.js.map": { type: "sourcemap" } },
};

const contractOf = (fields: Partial<ConstructorParameters<typeof CloudflareContract>[0]> = {}) =>
	CloudflareContract.make({ prefix: "shop", ...fields });

/** What `cf build --mode staging` writes for orders. */
const orders = (name = "shop-orders-staging") => ({
	name,
	compatibilityDate: "2026-09-01",
	workersDev: false,
	previewUrls: false,
	...(name === "shop-orders-staging" ? { domains: ["staging.example.com"] } : {}),
	env: {
		CART: { type: "durable-object", worker: name, exportName: "Cart" },
		DB: { type: "d1", name: "shop-orders-staging", id },
		API_KEY: { type: "secrets-store-secret", storeId: store, secretName: "SHOP_API_KEY_STAGING" },
	},
	exports: { Cart: { type: "durable-object", storage: "sqlite" } },
	manifest,
});

/** What `cf build --mode staging` writes for invoices. */
const invoices = (name = "shop-invoices-staging", ordersName = "shop-orders-staging") => ({
	name,
	compatibilityDate: "2026-09-01",
	workersDev: false,
	previewUrls: false,
	...(name === "shop-invoices-staging" ? { domains: ["staging-invoices.example.com"] } : {}),
	triggers: [{ type: "queue", name: "shop-invoices-staging" }],
	env: {
		MAIL: { type: "queue", name: "shop-invoices-staging" },
		ORDERS: { type: "worker", worker: ordersName },
	},
	manifest,
});

/** An output that binds only what `env` holds, for an app its environment gives no hostname. */
const bare = (name: string, env: Record<string, unknown>) => ({
	name,
	compatibilityDate: "2026-09-01",
	workersDev: false,
	previewUrls: false,
	env,
	manifest,
});

const root = (mode: string) => ({
	producer: { name: "wrangler", version: "4.0.0" },
	buildContext: { isPreview: false, mode },
});

const input = (fields: Partial<CheckInput>): CheckInput => ({
	contract: contractOf(),
	app: "orders",
	siblings: ["orders", "invoices"],
	target: on("staging"),
	bindings: provided,
	hostnames,
	root: root("staging"),
	worker: orders(),
	assets: false,
	...fields,
});

const passes = (fields: Partial<CheckInput>, label?: string) => expect(checkOutput(input(fields)), label).toEqual([]);

/** The output is refused, and one refusal matches. */
const refuses = (fields: Partial<CheckInput>, pattern: RegExp, label?: string) =>
	expect(checkOutput(input(fields)), label).toContainEqual(expect.stringMatching(pattern));

const ordersEnv = (env: Record<string, unknown>) => ({ worker: { ...orders(), env: { ...orders().env, ...env } } });
const invoicesWith = (fields: Record<string, unknown>) => ({ app: "invoices", worker: { ...invoices(), ...fields } });
const invoicesEnv = (env: Record<string, unknown>) => invoicesWith({ env: { ...invoices().env, ...env } });

/** The route a preview of pull request 12 answers on, for a host under example.com. */
const route = (host: string) => ({ type: "fetch", pattern: `${host}/*`, zone: "example.com" });

const production = { target: on("production"), root: root("production"), bindings: {}, hostnames: {} };

const to = (worker: string, exportName?: unknown) => ({
	type: "worker",
	worker,
	...(exportName === undefined ? {} : { exportName }),
});

describe("what the build writes", () => {
	it("passes for each Worker", () => {
		passes({});
		passes({ app: "invoices", worker: invoices() });
	});

	it("passes for a preview, with the pull request's names, staging's resources and its route", () => {
		passes({
			app: "invoices",
			target: preview(12),
			root: root("preview"),
			worker: {
				...invoices("shop-invoices-pr-12", "shop-orders-pr-12"),
				triggers: [route("pr-12-invoices.example.com")],
			},
		});
		passes({
			target: preview(12),
			root: root("preview"),
			worker: { ...orders("shop-orders-pr-12"), triggers: [route("pr-12.example.com")] },
		});
	});

	it("passes for production when it binds only what production provides", () => {
		const { DB: _db, API_KEY: _key, ...env } = orders("shop-orders").env;
		passes({
			...production,
			bindings: { orders: {}, invoices: { queues: { MAIL: "shop-invoices" } } },
			hostnames: { orders: "example.com" },
			worker: { ...orders("shop-orders"), env, domains: ["example.com"] },
		});
	});
});

describe("the caller's own arguments, each one refusal", () => {
	it.each<[string, Partial<CheckInput>, RegExp]>([
		["an app that is not a directory name", { app: "Orders!" }, /an app's directory/],
		["a preview of pull request 0", { target: preview(0), root: root("preview") }, /pull request/],
		["a local build", { target: { environment: "local" } }, /local build is never deployed/],
		["an app's name past 63 characters", { app: "a".repeat(59) }, /at most 63/],
		["a prefix that ends as a target's suffix", { contract: contractOf({ prefix: "shop-staging" }) }, /suffix/],
		["an app that ends as staging", { app: "orders-staging" }, /suffix/],
	])("refuses %s", (_label, fields, pattern) => {
		expect(checkOutput(input(fields))).toEqual([expect.stringMatching(pattern)]);
	});

	it("holds sibling names to the naming rules", () => {
		for (const sibling of ["console-staging", "orders-pr-12", "staging"]) {
			expect(
				checkOutput(
					input({
						...production,
						app: "storefront",
						siblings: ["storefront", sibling],
						worker: bare("shop-storefront", {}),
					}),
				),
				sibling,
			).toEqual([expect.stringMatching(/ends as a target's suffix/)]);
		}
	});

	it("returns a sibling's name that cannot be a Worker's alone, whatever the output holds", () => {
		const siblings = ["orders", "b".repeat(60)];
		for (const worker of [orders("evil"), null]) {
			expect(checkOutput(input({ siblings, worker })), JSON.stringify(worker)).toEqual([
				expect.stringMatching(/shop-b{60}-staging is 73 characters, and a Worker's name is at most 63/),
			]);
		}
	});

	it("never throws for bindings or hostnames of the wrong shape", () => {
		for (const bindings of [null, { orders: { d1: { DB: { id, name: "Bad Name" } } } }]) {
			expect(checkOutput(input({ bindings })), JSON.stringify(bindings)).toEqual([
				expect.stringMatching(/the bindings output/),
			]);
		}
		for (const bad of [null, { orders: "Not A Host" }]) {
			expect(checkOutput(input({ hostnames: bad })), JSON.stringify(bad)).toEqual([
				expect.stringMatching(/the hostnames output/),
			]);
		}
	});

	it("does not swallow an error that is not a refusal", () => {
		const bindings = {
			get orders(): never {
				throw new TypeError("a bug");
			},
		};
		expect(() => checkOutput(input({ bindings }))).toThrow("a bug");
	});
});

describe("the Worker's name", () => {
	it("must be the one the contract's prefix, the directory and the target give", () => {
		for (const name of ["other-site", "shop-orders", "shop-orders-pr-12", "shop-invoices-staging", ""]) {
			refuses({ worker: orders(name) }, / name /, name);
		}
		refuses({ target: preview(12), root: root("preview"), worker: orders("shop-orders-pr-13") }, / name /);
		refuses({ contract: contractOf({ prefix: "other" }) }, / name /);
	});
});

describe("resources", () => {
	it("a D1 binding must be the database the environment provides under that name", () => {
		const database = { type: "d1", name: "shop-orders-staging", id };
		refuses(ordersEnv({ DB: { ...database, id: otherId } }), /env\.DB/);
		refuses(ordersEnv({ DB: { ...database, name: "someone-elses" } }), /env\.DB/);
		refuses(ordersEnv({ DB: { type: "d1", name: "shop-orders-staging" } }), /env\.DB/, "no id: one is provisioned");
		refuses(ordersEnv({ DB: { ...database, jurisdiction: "eu" } }), /env\.DB/);
		refuses(ordersEnv({ OTHER: database }), /env\.OTHER/);
		refuses({ bindings: { orders: {} } }, /env\.DB/, "the environment provides no database");
	});

	it("a queue binding or trigger must be a queue the environment provides to this app", () => {
		refuses(invoicesEnv({ MAIL: { type: "queue", name: "shop-invoices" } }), /env\.MAIL/);
		refuses(invoicesEnv({ MAIL: { type: "queue", name: "shop-invoices-staging", deliveryDelay: 5 } }), /env\.MAIL/);
		refuses(invoicesWith({ triggers: [{ type: "queue", name: "shop-invoices" }] }), /trigger/);
		refuses(invoicesWith({ triggers: [{ type: "cron", schedule: "* * * * *" }] }), /trigger/);
		refuses(invoicesWith({ triggers: "queue" }), /triggers must be a list/);
	});

	it("a secret binding must be the store secret the environment provides to this app under that name", () => {
		const secret = { type: "secrets-store-secret", storeId: store, secretName: "SHOP_API_KEY_STAGING" };
		passes(ordersEnv({ API_KEY: secret }));
		refuses(
			ordersEnv({ API_KEY: { ...secret, storeId: "f".repeat(32) } }),
			/env\.API_KEY.*tofu\/staging provides to orders as API_KEY/,
		);
		refuses(ordersEnv({ API_KEY: { ...secret, secretName: "SHOP_OTHER_STAGING" } }), /env\.API_KEY/);
		refuses(ordersEnv({ API_KEY: { ...secret, comment: "x" } }), /env\.API_KEY/, "an extra key");
		refuses(ordersEnv({ API_KEY: { type: "secrets-store-secret", storeId: store } }), /env\.API_KEY/, "no name");
		refuses(ordersEnv({ OTHER: secret }), /env\.OTHER/, "a binding name the environment does not provide");
		refuses(
			{ bindings: { ...provided, orders: { d1: provided.orders.d1 } } },
			/env\.API_KEY/,
			"the environment provides none",
		);
	});

	it("a preview's missing resource is looked for in staging", () => {
		refuses(
			{ target: preview(12), root: root("preview"), bindings: { orders: {} }, worker: orders("shop-orders-pr-12") },
			/tofu\/staging/,
		);
	});

	const withBucket = { ...provided, orders: { ...provided.orders, r2: { FILES: { name: "shop-files" } } } };
	const bucket = /env\.FILES must be the r2 bucket tofu\/staging provides to orders as FILES/;

	it("passes an r2 bucket the environment provides", () => {
		passes({ bindings: withBucket, ...ordersEnv({ FILES: { type: "r2", name: "shop-files" } }) });
	});

	it.each<[string, unknown, unknown]>([
		["another bucket", withBucket, { type: "r2", name: "other-files" }],
		["a field the contract does not have", withBucket, { type: "r2", name: "shop-files", jurisdiction: "eu" }],
		["a bucket the environment does not provide", provided, { type: "r2", name: "shop-files" }],
	])("refuses an r2 binding with %s", (_label, bindings, binding) => {
		refuses({ bindings, ...ordersEnv({ FILES: binding }) }, bucket);
	});
});

describe("service bindings to siblings", () => {
	const bind = (binding: unknown) => invoicesEnv({ ORDERS: binding });

	it("must name a sibling's Worker in the same target", () => {
		refuses(bind(to("shop-orders")), /env\.ORDERS/, "production's Worker");
		refuses(bind(to("other-site")), /env\.ORDERS/);
		refuses(bind({ ...to("shop-orders-staging"), props: { all: true } }), /env\.ORDERS/);
		refuses(bind(to("shop-ghost-staging")), /env\.ORDERS/);
		passes(bind(to("shop-orders-staging", "Api")));
	});

	it("cannot name the Worker itself, and its export must be a class name", () => {
		refuses(bind(to("shop-invoices-staging")), /env\.ORDERS/);
		refuses(bind(to("shop-orders-staging", "not a class")), /env\.ORDERS/);
		refuses(bind(to("shop-orders-staging", 7)), /env\.ORDERS/);
	});

	it("says what a worker binding may be", () => {
		refuses(
			bind(to("shop-orders")),
			/must bind a sibling app's Worker in the same target, or a Worker cloudflare\.contract\.jsonc lists for this app and binding, with no props$/,
		);
	});
});

describe("an isolated app", () => {
	const contract = contractOf({ isolated: ["console"] });
	const siblings = ["orders", "invoices", "console", "storefront"];

	it("is bound by no other app, by any export, in any target", () => {
		for (const app of ["orders", "invoices", "storefront"]) {
			for (const exportName of [undefined, "LedgerRpc"]) {
				const shared = { contract, siblings, app, hostnames: {}, bindings: {} };
				refuses(
					{ ...shared, worker: bare(`shop-${app}-staging`, { CONSOLE: to("shop-console-staging", exportName) }) },
					/env\.CONSOLE/,
					`${app} staging ${exportName ?? "default"}`,
				);
				refuses(
					{
						...shared,
						target: preview(12),
						root: root("preview"),
						worker: bare(`shop-${app}-pr-12`, { CONSOLE: to("shop-console-pr-12", exportName) }),
					},
					/env\.CONSOLE/,
					`${app} preview ${exportName ?? "default"}`,
				);
			}
		}
	});

	it("leaves the other siblings bound as before", () => {
		const shared = { contract, siblings, app: "storefront", hostnames: {}, bindings: {} };
		passes({ ...shared, worker: bare("shop-storefront-staging", { INVOICES: to("shop-invoices-staging") }) });
		passes({
			...shared,
			target: preview(12),
			root: root("preview"),
			worker: bare("shop-storefront-pr-12", { INVOICES: to("shop-invoices-pr-12", "Api") }),
		});
	});

	it("binds its own siblings", () => {
		passes({
			contract,
			siblings,
			app: "console",
			hostnames: {},
			worker: bare("shop-console-staging", { ORDERS: to("shop-orders-staging") }),
		});
	});

	it("is not isolated by a contract that does not say so", () => {
		passes({
			siblings,
			app: "storefront",
			hostnames: {},
			worker: bare("shop-storefront-staging", { CONSOLE: to("shop-console-staging") }),
		});
	});
});

describe("names the contract file holds", () => {
	const entry = {
		binding: "LEDGER",
		production: { worker: "vault-api" },
		staging: { worker: "vault-api-staging" },
	};

	it("refuses an isolated name that is no app here", () => {
		expect(checkOutput(input({ contract: contractOf({ isolated: ["consle"] }) }))).toEqual([
			expect.stringMatching(/isolated.* consle/),
		]);
	});

	it("refuses an external entry for an app that is no app here", () => {
		expect(checkOutput(input({ contract: contractOf({ external: [{ ...entry, app: "consle" }] }) }))).toEqual([
			expect.stringMatching(/external.* consle/),
		]);
	});

	it("accepts the checked app, though it is not among the siblings", () => {
		passes({ contract: contractOf({ isolated: ["orders"], external: [{ ...entry, app: "orders" }] }), siblings: [] });
	});
});

describe("service bindings to another repository's Workers", () => {
	const ledger = {
		app: "orders",
		binding: "LEDGER",
		production: { worker: "vault-api", entrypoint: "LedgerRpc" },
		staging: { worker: "vault-api", entrypoint: "StagingLedgerRpc" },
	};
	const contract = contractOf({ external: [ledger] });
	const siblings = ["orders", "invoices"];
	const staging = (binding: unknown, name = "LEDGER") => ({ contract, ...ordersEnv({ [name]: binding }) });
	const inProduction = (binding: unknown) => ({
		contract,
		...production,
		worker: bare("shop-orders", { LEDGER: binding }),
	});
	const inPreview = (binding: unknown, listed = contract) => ({
		contract: listed,
		target: preview(12),
		root: root("preview"),
		hostnames: {},
		worker: bare("shop-orders-pr-12", { LEDGER: binding }),
	});

	it("passes the listed Worker through the listed entrypoint of the target", () => {
		passes(staging(to("vault-api", "StagingLedgerRpc")));
		passes(inProduction(to("vault-api", "LedgerRpc")));
	});

	it.each<[string, Partial<CheckInput>]>([
		["staging through production's entrypoint", staging(to("vault-api", "LedgerRpc"))],
		["production through staging's entrypoint", inProduction(to("vault-api", "StagingLedgerRpc"))],
		["an entrypoint the contract does not list", staging(to("vault-api", "OtherRpc"))],
		["no entrypoint where one is listed", staging(to("vault-api"))],
		["no entrypoint in production", inProduction(to("vault-api"))],
		["another Worker", staging(to("other-api", "StagingLedgerRpc"))],
		["props", staging({ ...to("vault-api", "StagingLedgerRpc"), props: { all: true } })],
	])("refuses %s", (_label, fields) => {
		refuses(fields, /env\.LEDGER/);
	});

	it("refuses another binding name", () => {
		refuses(staging(to("vault-api", "StagingLedgerRpc"), "OTHER"), /env\.OTHER/);
	});

	it("refuses another app", () => {
		for (const [target, worker] of [
			[on("staging"), "shop-invoices-staging"],
			[on("production"), "shop-invoices"],
		] as const) {
			const exportName = target.environment === "staging" ? "StagingLedgerRpc" : "LedgerRpc";
			refuses(
				{
					contract,
					siblings,
					app: "invoices",
					target,
					root: root(target.environment),
					hostnames: {},
					bindings: {},
					worker: bare(worker, { LEDGER: to("vault-api", exportName) }),
				},
				/env\.LEDGER/,
				target.environment,
			);
		}
	});

	it("refuses an app of the same name under a contract that lists nothing", () => {
		refuses(
			{
				contract: contractOf({ prefix: "other" }),
				worker: bare("other-orders-staging", { LEDGER: to("vault-api", "StagingLedgerRpc") }),
				hostnames: {},
			},
			/env\.LEDGER/,
		);
	});

	it("refuses a preview anything when the entry has no preview field", () => {
		refuses(inPreview(to("vault-api", "StagingLedgerRpc")), /env\.LEDGER/, "staging's");
		refuses(inPreview(to("vault-api", "LedgerRpc")), /env\.LEDGER/, "production's");
	});

	it("gives a preview staging's Worker and not production's when the entry says so", () => {
		const listed = contractOf({ external: [{ ...ledger, preview: "staging" }] });
		passes(inPreview(to("vault-api", "StagingLedgerRpc"), listed));
		refuses(inPreview(to("vault-api", "LedgerRpc"), listed), /env\.LEDGER/);
	});

	it("takes only the default export where the entry names no entrypoint", () => {
		const listed = contractOf({
			external: [
				{
					app: "orders",
					binding: "LEDGER",
					production: { worker: "vault-api" },
					staging: { worker: "vault-api-staging" },
				},
			],
		});
		passes({ ...staging(to("vault-api-staging")), contract: listed });
		passes({ ...inProduction(to("vault-api")), contract: listed });
		for (const binding of [
			to("vault-api-staging", "LedgerRpc"),
			to("vault-api"),
			to("vault-api-pr-12"),
			to("other-api-staging"),
			{ ...to("vault-api-staging"), props: { all: true } },
		]) {
			refuses({ ...staging(binding), contract: listed }, /env\.LEDGER/, JSON.stringify(binding));
		}
	});
});

describe("Durable Objects", () => {
	it("a binding must be this Worker's own class", () => {
		refuses(ordersEnv({ CART: { type: "durable-object", worker: "shop-orders", exportName: "Cart" } }), /env\.CART/);
		refuses(
			ordersEnv({ CART: { type: "durable-object", worker: "shop-orders-staging", exportName: "Ghost" } }),
			/env\.CART/,
		);
	});

	const withExport = (extra: Record<string, unknown>) => ({
		worker: { ...orders(), exports: { ...orders().exports, ...extra } },
	});

	it("a class moved between Workers is refused, in or out", () => {
		const moved = { type: "durable-object", storage: "sqlite" };
		refuses(
			withExport({ Taken: { ...moved, state: "expecting-transfer", transferFrom: "shop-orders" } }),
			/exports\.Taken/,
		);
		refuses(
			withExport({ Given: { type: "durable-object", state: "transferred", transferredTo: "other" } }),
			/exports\.Given/,
		);
		refuses(withExport({ Flow: { type: "workflow", name: "flow" } }), /exports\.Flow/);
		refuses(withExport({ Boxed: { ...moved, container: "box" } }), /exports\.Boxed/);
		passes(withExport({ Old: { type: "durable-object", state: "deleted" } }));
		passes(withExport({ Was: { type: "durable-object", state: "renamed", renamedTo: "Cart" } }));
		refuses(withExport({ Was: { type: "durable-object", state: "renamed", renamedTo: "Ghost" } }), /exports\.Was/);
	});

	it("a value of the wrong type never passes for the right one", () => {
		const only = (value: unknown) => ({ worker: { ...orders(), exports: { Cart: value } } });
		refuses(only({ type: "durable-object", storage: ["sqlite"] }), /exports\.Cart/);
		refuses(only({ type: "durable-object", storage: "memory" }), /exports\.Cart/);
		refuses(only({ type: "durable-object", state: "deleted", storage: "sqlite" }), /exports\.Cart/);
		refuses(only({ type: "worker" }), /exports\.Cart/);
		refuses(
			{ worker: { ...orders(), exports: { "not a class": { type: "durable-object", storage: "sqlite" } } } },
			/exports\./,
		);
		refuses({ worker: { ...orders(), exports: [] } }, /exports must be an object/);
	});
});

describe("what the contract does not have", () => {
	it("refuses a binding of another kind", () => {
		for (const binding of [
			{ type: "kv", id: "abc" },
			{ type: "secrets-store-secret", storeId: "s", name: "n" },
			{ type: "unsafe", name: "x" },
			{ type: "json", value: { a: 1 } },
			"DB",
			null,
		]) {
			refuses(ordersEnv({ EXTRA: binding }), /env\.EXTRA/, JSON.stringify(binding));
		}
		refuses(
			{ worker: { ...orders(), env: JSON.parse('{"__proto__":{"type":"d1"},"constructor":{"type":"d1"}}') } },
			/binding name/,
		);
		refuses({ worker: { ...orders(), env: [] } }, /env must be an object/);
	});

	it("refuses another field of the Worker's config", () => {
		for (const [key, value] of Object.entries({
			domains: ["example.com"],
			assets: { directory: "./public" },
			unsafe: { metadata: {} },
			experimental: { firstPartyWorker: true },
			tailConsumers: [{ worker: "x" }],
			access: {},
			placement: { mode: "smart" },
		})) {
			refuses({ worker: { ...orders(), [key]: value } }, new RegExp(key), key);
		}
		for (const whole of [null, [], "orders"]) refuses({ worker: whole }, /worker\.config\.json/);
	});

	it("checks the date and the flags", () => {
		refuses({ worker: { ...orders(), compatibilityDate: "yesterday" } }, /compatibilityDate/);
		refuses({ worker: { ...orders(), compatibilityDate: 20260901 } }, /compatibilityDate/);
		refuses({ worker: { ...orders(), compatibilityFlags: "nodejs_compat" } }, /compatibilityFlags/);
		refuses({ worker: { ...orders(), compatibilityFlags: ["Not A Flag"] } }, /compatibilityFlags/);
		passes({ worker: { ...orders(), compatibilityFlags: ["nodejs_compat"] } });
	});

	it("refuses a key two readers can disagree about, wherever it appears", () => {
		const proto = JSON.parse('{"exports":{"__proto__":{"type":"durable-object","storage":"sqlite"}}}');
		refuses({ worker: { ...orders(), ...proto } }, /__proto__/);
		const modules = JSON.parse(
			'{"type":"complete","mainModule":"index.js","modules":{"index.js":{"type":"esm"},"__proto__":{"type":"esm"}}}',
		);
		refuses({ worker: { ...orders(), manifest: modules } }, /__proto__/);
		refuses(
			{ worker: { ...orders(), exports: { constructor: { type: "durable-object", storage: "sqlite" } } } },
			/constructor/,
		);
		refuses({ root: { ...root("staging"), producer: { constructor: 1 } } }, /two readers/);
	});
});

describe("the manifest", () => {
	const withManifest = (value: unknown) => ({ worker: { ...orders(), manifest: value } });

	it("must name modules inside the bundle, the main one among them", () => {
		refuses(withManifest(undefined), /manifest/);
		refuses(withManifest({ ...manifest, mainModule: "other.js" }), /manifest\.mainModule/);
		for (const path of ["../outside.js", "/etc/passwd", "a/../../b.js", "./index.js", ""]) {
			refuses(
				withManifest({ type: "complete", mainModule: path, modules: { [path]: { type: "esm" } } }),
				/manifest/,
				path,
			);
		}
		refuses(withManifest({ ...manifest, modules: { "index.js": { type: "esm", extra: 1 } } }), /manifest/);
		refuses(withManifest({ ...manifest, modules: { "index.js": { type: ["esm"] } } }), /manifest/);
		refuses(withManifest({ ...manifest, modules: { "index.js": { type: "python" } } }), /manifest/);
		refuses(withManifest({ ...manifest, extra: 1 }), /manifest/);
	});

	it("may be partial only when it leaves out its main module", () => {
		passes(withManifest({ type: "partial", mainModule: "index.js", modules: {} }));
		passes(withManifest({ type: "partial", mainModule: "index.js", modules: { "x.wasm": { type: "wasm" } } }));
		refuses(withManifest({ ...manifest, type: "partial" }), /manifest\.mainModule must not be listed/);
		refuses(withManifest({ type: "partial", mainModule: "../index.js", modules: {} }), /manifest/);
		refuses(withManifest({ type: "some", mainModule: "index.js", modules: {} }), /manifest/);
	});

	it("may be left out only by an output that is assets and nothing else", () => {
		const { manifest: _manifest, exports: _exports, ...none } = orders();
		const only = { ...none, env: { ASSETS: { type: "assets" } } };
		passes({ assets: true, bindings: { ...provided, orders: {} }, worker: only });
		refuses({ assets: false, worker: only }, /manifest/);
		refuses({ assets: true, worker: { ...only, env: { ...only.env, DB: orders().env.DB } } }, /manifest/);
		refuses({ assets: true, worker: { ...only, exports: orders().exports } }, /manifest/);
	});
});

describe("static assets", () => {
	const withAssets = (assets: unknown, env: Record<string, unknown> = { ASSETS: { type: "assets" } }) => ({
		assets: true,
		worker: { ...orders(), assets, env: { ...orders().env, ...env } },
	});

	it("may be served in the four ways, and in no other", () => {
		passes(
			withAssets({
				htmlHandling: "auto-trailing-slash",
				notFoundHandling: "404-page",
				basePath: "/static",
				runWorkerFirst: ["/api/*"],
			}),
		);
		passes(withAssets({ runWorkerFirst: true }));
		refuses(withAssets({ directory: "../../" }), / assets /);
		refuses(withAssets({ notFoundHandling: "everything" }), / assets /);
		refuses(withAssets({ htmlHandling: "sometimes" }), / assets /);
		refuses(withAssets({ basePath: "no-slash" }), / assets /);
		refuses(withAssets({ runWorkerFirst: ["api"] }), / assets /);
		refuses(withAssets({ runWorkerFirst: Array.from({ length: 101 }, () => "/a") }), / assets /);
	});

	it("are bound once, with nothing passed, and only where the output holds them", () => {
		refuses(withAssets({}, { ASSETS: { type: "assets" }, MORE: { type: "assets" } }), /env\.MORE/);
		refuses(withAssets({}, { ASSETS: { type: "assets", directory: "/" } }), /env\.ASSETS/);
		refuses({ assets: false, ...ordersEnv({ ASSETS: { type: "assets" } }) }, /env\.ASSETS/);
		refuses({ assets: false, worker: { ...orders(), assets: {} } }, / assets /);
	});
});

describe("the build's own record", () => {
	it("must match the target and carry no account settings", () => {
		refuses({ root: root("production") }, /buildContext\.mode/);
		refuses({ root: { ...root("staging"), settings: { accountId: "x" } } }, /settings holds account settings/);
		refuses({ root: { buildContext: { isPreview: true, mode: "staging" } } }, /isPreview/);
		refuses({ root: { buildContext: { isPreview: false, mode: "staging", extra: 1 } } }, /buildContext/);
		refuses({ root: null }, /config\.json/);
		refuses({ root: { ...root("staging"), extra: 1 } }, /extra/);
	});

	it("names its producer in plain text, since the deploy prints it", () => {
		const withProducer = (producer: unknown) => ({ root: { ...root("staging"), producer } });
		refuses(withProducer({ name: "a", version: "b", "x\n::warning::forged": 1 }), /producer/);
		refuses(withProducer({ name: "a\n::warning::forged", version: "1" }), /producer/);
		refuses(withProducer({ name: "wrangler" }), /producer/);
		refuses(withProducer("wrangler"), /producer/);
		passes({ root: { buildContext: { isPreview: false, mode: "staging" } } });
	});
});

describe("refusals", () => {
	it("are reported all at once, and none can start a line of its own", () => {
		const key = "X\n::error title=forged::";
		const refusals = checkOutput(
			input({ root: root("production"), worker: { ...orders("wrong"), [key]: 1, domains: ["a"] } }),
		);
		expect(refusals.length).toBeGreaterThanOrEqual(4);
		for (const refusal of refusals) {
			expect(refusal).toMatch(/^[\x20-\x7e]+$/);
			expect(refusal.startsWith("::")).toBe(false);
		}
	});
});

describe("the Worker's addresses", () => {
	it("has no workers.dev address: both switches are stated and off", () => {
		for (const key of ["workersDev", "previewUrls"] as const) {
			refuses({ worker: { ...orders(), [key]: true } }, new RegExp(key), key);
			const { [key]: _, ...without } = orders();
			refuses({ worker: without }, new RegExp(key), `${key} absent`);
		}
	});

	const { domains: _domains, ...noDomains } = orders();
	const withDomains = (domains: unknown) => ({ worker: { ...orders(), domains } });

	it("answers on the hostname its environment gives it, and no other", () => {
		passes(withDomains(["staging.example.com"]));
		refuses({ worker: noDomains }, /domains/, "the hostname is missing");
		refuses(withDomains([]), /domains/);
		refuses(withDomains(["example.com"]), /domains/, "production's hostname");
		refuses(withDomains(["staging.example.com", "evil.example"]), /domains/);
		refuses(withDomains(["staging-invoices.example.com"]), /domains/, "a sibling's hostname");
		refuses(withDomains([{ hostname: "staging.example.com", production: true, previews: true }]), /domains/);
		refuses(withDomains("staging.example.com"), /domains/);
	});

	const none = { invoices: "staging-invoices.example.com" };

	it("has none when its environment gives it none", () => {
		passes({ hostnames: none, worker: noDomains });
		passes({ hostnames: none, worker: { ...noDomains, domains: [] } });
		refuses({ hostnames: none, ...withDomains(["staging.example.com"]) }, /domains/);
	});

	const inPreview = (worker: Record<string, unknown>) => ({ target: preview(12), root: root("preview"), worker });
	const withRoute = (...triggers: unknown[]) => inPreview({ ...orders("shop-orders-pr-12"), triggers });
	const ours = route("pr-12.example.com");

	it("answers in a preview through exactly one route, on staging's hostname", () => {
		passes(withRoute(ours));
		refuses(withRoute(), /triggers/, "the route is missing");
		refuses(withRoute(route("pr-13.example.com")), /triggers/, "another pull request's host");
		refuses(withRoute(route("staging.example.com")), /triggers/, "staging's host");
		refuses(withRoute(route("pr-12-invoices.example.com")), /triggers/, "a sibling's host");
		refuses(withRoute({ ...ours, pattern: "pr-12.example.com/" }), /triggers/, "a narrower route");
		refuses(withRoute({ ...ours, pattern: "*pr-12.example.com/*" }), /triggers/);
		refuses(withRoute({ ...ours, zone: "example.org" }), /triggers/, "another zone");
		refuses(withRoute({ type: "fetch", pattern: ours.pattern, zone_id: "abc" }), /triggers/);
		refuses(withRoute({ ...ours, enabled: true }), /triggers/, "an extra field");
		refuses(withRoute(ours, ours), /triggers/, "two routes");
		refuses(withRoute(ours, { type: "queue", name: "shop-invoices-staging" }), /triggers/);
		refuses(
			inPreview({ ...orders("shop-orders-pr-12"), triggers: [ours], domains: ["pr-12.example.com"] }),
			/domains/,
			"a custom domain",
		);
	});

	it("never consumes a queue in a preview", () => {
		refuses(
			{
				app: "invoices",
				target: preview(12),
				root: root("preview"),
				worker: invoices("shop-invoices-pr-12", "shop-orders-pr-12"),
			},
			/triggers.*preview/,
		);
	});

	it("has no route in a preview of an app staging gives no hostname", () => {
		passes({ hostnames: none, ...inPreview(orders("shop-orders-pr-12")) });
		refuses({ hostnames: none, ...withRoute(ours) }, /triggers must be empty/);
	});

	it("needs staging's hostname to have staging's form for a preview", () => {
		expect(checkOutput(input({ hostnames: { orders: "example.com" }, ...withRoute(ours) }))).toEqual([
			expect.stringMatching(/staging's hostname/),
		]);
	});

	it("answers through a route only in a preview", () => {
		refuses({ worker: { ...orders(), triggers: [route("staging.example.com")] } }, /trigger/);
	});
});

describe("settings, triggers and text", () => {
	const rich = {
		orders: { ...provided.orders, kv: { SESSIONS: { id: kvId } }, rate_limits: { LIMIT: { namespace_id: "700002" } } },
		invoices: { queues: { MAIL: "shop-invoices-staging", OUTBOX_DEAD: "shop-invoices-dlq-staging" } },
	};
	const richEnv = {
		...orders().env,
		SESSIONS: { type: "kv", id: kvId },
		LIMIT: { type: "rate-limit", namespace: "700002", simple: { limit: 10, period: 60 } },
		ENVIRONMENT: { type: "text", value: "staging" },
	};
	const richOrders = (extra: Record<string, unknown> = {}, env: Record<string, unknown> = {}) => ({
		bindings: rich,
		worker: { ...orders(), env: { ...richEnv, ...env }, ...extra },
	});
	const consumer = (settings: Record<string, unknown>) => ({
		bindings: rich,
		...invoicesWith({ triggers: [{ type: "queue", name: "shop-invoices-staging", ...settings }] }),
	});
	const schedule = (cron: string) => ({ type: "scheduled", schedule: cron });

	it("passes kv, a rate limit and a text var the environment provides", () => {
		passes(richOrders());
	});

	it("refuses another namespace", () => {
		const kv = /env\.SESSIONS.*kv namespace tofu\/staging provides/;
		refuses(richOrders({}, { SESSIONS: { type: "kv", id: "f".repeat(32) } }), kv);
		refuses(
			richOrders({}, { LIMIT: { type: "rate-limit", namespace: "700001", simple: { limit: 10, period: 60 } } }),
			/env\.LIMIT.*rate limit tofu\/staging provides/,
		);
		refuses({ ...richOrders(), bindings: provided }, kv, "a namespace nothing provides");
	});

	it("refuses a rate limit out of bounds", () => {
		for (const simple of [
			{ limit: 10, period: 30 },
			{ limit: 0, period: 60 },
			{ limit: 1.5, period: 60 },
			{ limit: 10 },
		]) {
			refuses(
				richOrders({}, { LIMIT: { type: "rate-limit", namespace: "700002", simple } }),
				/env\.LIMIT/,
				JSON.stringify(simple),
			);
		}
	});

	it("refuses a text var over 5120 characters", () => {
		passes(richOrders({}, { NOTE: { type: "text", value: "x".repeat(5120) } }));
		for (const value of ["x".repeat(5121), 5, null]) {
			refuses(richOrders({}, { NOTE: { type: "text", value } }), /env\.NOTE.*text/, String(value).slice(0, 8));
		}
	});

	it("refuses a json binding", () => {
		refuses(richOrders({}, { DATA: { type: "json", value: { a: 1 } } }), /env\.DATA/);
	});

	it("passes a consumer with its settings and a dead-letter queue", () => {
		passes(
			consumer({
				deadLetterQueue: "shop-invoices-dlq-staging",
				maxBatchSize: 10,
				maxBatchTimeout: 1,
				maxRetries: 5,
				retryDelay: 30,
				maxConcurrency: 1,
			}),
		);
	});

	it.each<[string, Record<string, unknown>]>([
		["a dead-letter queue it is not given", { deadLetterQueue: "shop-orders-dlq-staging" }],
		["a dead-letter queue equal to its own", { deadLetterQueue: "shop-invoices-staging" }],
		["a dead-letter queue that is not given, by name", { deadLetterQueue: "other" }],
		["a queue name that is not a string", { name: ["shop-invoices-staging"] }],
		["another type of trigger", { type: "fetch" }],
		["visibilityTimeoutMs", { visibilityTimeoutMs: 1000 }],
		["maxBatchSize 0", { maxBatchSize: 0 }],
		["maxBatchSize 101", { maxBatchSize: 101 }],
		["maxBatchTimeout 61", { maxBatchTimeout: 61 }],
		["maxRetries 101", { maxRetries: 101 }],
		["retryDelay 43201", { retryDelay: 43_201 }],
		["maxConcurrency 0", { maxConcurrency: 0 }],
		["maxConcurrency 251", { maxConcurrency: 251 }],
		["a setting that is a string", { maxBatchSize: "10" }],
		["a setting that is not an integer", { maxRetries: 1.5 }],
	])("refuses %s", (_label, settings) => {
		refuses(consumer(settings), /triggers\[0\]/);
	});

	it("passes schedules in staging, at most ten", () => {
		passes(richOrders({ triggers: ["*/15 * * * *", "0 4 * * *", "7,22,37,52 * * * *"].map(schedule) }));
		const many = (length: number) => Array.from({ length }, (_, i) => schedule(`${i} * * * *`));
		passes(richOrders({ triggers: many(10) }));
		refuses(richOrders({ triggers: many(11) }), /triggers may hold at most 10 schedules/);
	});

	it("refuses a schedule that is not five cron fields", () => {
		for (const cron of ["0 0 4 * * *", "0 4 * *", "@daily", "0 4 * * *\n", "0  4 * * *"]) {
			refuses(richOrders({ triggers: [schedule(cron)] }), /triggers\[0\]/, JSON.stringify(cron));
		}
	});

	it("refuses a schedule in a preview", () => {
		const name = "shop-orders-pr-12";
		refuses(
			{
				target: preview(12),
				root: root("preview"),
				...richOrders(
					{ name, domains: [], triggers: [route("pr-12.example.com"), schedule("0 4 * * *")] },
					{ CART: { type: "durable-object", worker: name, exportName: "Cart" } },
				),
			},
			/triggers.*runs a schedule/,
		);
	});

	it("passes observability on, with a sampling rate", () => {
		passes(richOrders({ observability: { enabled: true, headSamplingRate: 0.5 } }));
	});

	it("refuses log destinations", () => {
		for (const observability of [
			{ enabled: true, logs: { destinations: ["elsewhere"] } },
			{ enabled: true, traces: { enabled: true } },
			{ enabled: "yes" },
			{ headSamplingRate: 2 },
			[],
		]) {
			refuses(richOrders({ observability }), /observability/, JSON.stringify(observability));
		}
	});
});
