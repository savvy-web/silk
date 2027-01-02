import { describe, expect, it } from "@effect/vitest";
import { CloudflareContractError, addressOf, parseBindings } from "../../src/cloudflare/index.js";
import { parseHostnames, previewRoute } from "../../src/cloudflare/outputs.js";

const database = "11111111-2222-3333-4444-555555555555";
const store = "0123456789abcdef0123456789abcdef";
const kvId = "fedcba9876543210fedcba9876543210";

describe("parseBindings", () => {
	it("reads every kind, and gives a kind that is left out no entries", () => {
		const parsed = parseBindings({
			orders: {
				d1: { DB: { id: database, name: "shop-orders-staging" } },
				queues: { MAIL: "shop-mail-staging" },
				secrets: { API_KEY: { store_id: store, name: "SHOP_API_KEY" } },
				kv: { SESSIONS: { id: kvId } },
				rate_limits: { LIMIT: { namespace_id: "2147483647" } },
				r2: { FILES: { name: "shop-files" } },
			},
			console: {},
		});
		expect(parsed.orders).toEqual({
			d1: { DB: { id: database, name: "shop-orders-staging" } },
			queues: { MAIL: "shop-mail-staging" },
			secrets: { API_KEY: { storeId: store, name: "SHOP_API_KEY" } },
			kv: { SESSIONS: { id: kvId } },
			rateLimits: { LIMIT: { namespace: "2147483647" } },
			r2: { FILES: { name: "shop-files" } },
		});
		expect(parsed.console).toEqual({ d1: {}, queues: {}, secrets: {}, kv: {}, rateLimits: {}, r2: {} });
	});

	it("is checked whole: a wrong shape anywhere fails", () => {
		for (const bindings of [
			null,
			{ orders: { d1: { DB: database } } },
			{ orders: { d1: { DB: { id: `${database}x`, name: "a" } } } },
			{ orders: { d1: { DB: { id: database, name: "Bad Name" } } } },
			{ orders: { d1: { db: { id: database, name: "a" } } } },
			{ orders: { d1: [] } },
			{ orders: { hyperdrive: {} } },
			{ orders: { kv: { SESSIONS: { id: "short" } } } },
			{ orders: { secrets: { API_KEY: { store_id: "ABC", name: "SHOP_X" } } } },
			{ orders: { secrets: { API_KEY: { store_id: store, name: "lower" } } } },
			{ orders: { secrets: { API_KEY: { store_id: store } } } },
			{ orders: { secrets: { API_KEY: { store_id: store, name: "SHOP_X", extra: 1 } } } },
			{ orders: { secrets: { apiKey: { store_id: store, name: "SHOP_X" } } } },
			{ "Not An App": {} },
			{ console: { queues: { MAIL: "Bad Queue" } } },
			[],
		]) {
			expect(() => parseBindings(bindings), JSON.stringify(bindings)).toThrow(/the bindings output/);
			expect(() => parseBindings(bindings)).toThrow(CloudflareContractError);
		}
	});

	it("names the field", () => {
		expect(() => parseBindings({ orders: { kv: { SESSIONS: { id: "abc" } } } })).toThrow(
			"the bindings output: bindings.orders.kv.SESSIONS.id must be a KV namespace id",
		);
		expect(() => parseBindings({ orders: { kv: { SESSIONS: { id: kvId, title: "x" } } } })).toThrow(
			/kv\.SESSIONS\.title is not a field this contract has/,
		);
	});

	it("refuses a rate-limit namespace that is not an integer in range", () => {
		for (const namespace_id of ["0", "01", "2147483648", "1.5", 7]) {
			expect(() => parseBindings({ orders: { rate_limits: { LIMIT: { namespace_id } } } })).toThrow(/namespace_id/);
		}
	});

	it("refuses an r2 bucket name that is not one", () => {
		for (const name of ["ab", "-abc", "abc-", "Shop_Files", "a".repeat(64)]) {
			expect(() => parseBindings({ orders: { r2: { FILES: { name } } } }), name).toThrow(/r2\.FILES\.name/);
		}
		expect(() => parseBindings({ orders: { r2: { FILES: { name: "shop-files", jurisdiction: "eu" } } } })).toThrow(
			/r2\.FILES\.jurisdiction is not a field this contract has/,
		);
	});
});

describe("parseHostnames", () => {
	it("reads app directory to hostname", () => {
		expect(parseHostnames({ orders: "staging.example.com" })).toEqual({ orders: "staging.example.com" });
	});

	it("refuses the wrong shape", () => {
		for (const bad of [
			null,
			[],
			{ orders: 7 },
			{ orders: "Not A Host" },
			{ orders: "nodots" },
			{ "Bad App": "a.b" },
			{ orders: "a..b" },
		]) {
			expect(() => parseHostnames(bad), JSON.stringify(bad)).toThrow(/the hostnames output/);
			expect(() => parseHostnames(bad)).toThrow(CloudflareContractError);
		}
	});
});

describe("addressOf", () => {
	const hostnames = { orders: "staging.example.com" };

	it("is the hostname the environment gives the app, and no route, outside a preview", () => {
		expect(addressOf(hostnames, "orders", { environment: "staging" })).toEqual({ hostname: "staging.example.com" });
	});

	it("is a route, and never staging's hostname, in a preview", () => {
		expect(addressOf(hostnames, "orders", { environment: "preview", pullRequest: 12 })).toEqual({
			route: { pattern: "pr-12.example.com/*", zone: "example.com" },
		});
	});

	it("is neither for an app that is given none, a built-in property's name included", () => {
		for (const environment of ["production", "staging"] as const) {
			expect(addressOf(hostnames, "constructor", { environment })).toEqual({});
		}
		expect(addressOf(hostnames, "invoices", { environment: "preview", pullRequest: 12 })).toEqual({});
	});
});

describe("previewRoute", () => {
	it("puts the pull request in place of staging", () => {
		expect(previewRoute("staging.example.com", 12)).toEqual({ pattern: "pr-12.example.com/*", zone: "example.com" });
		expect(previewRoute("staging-console.example.com", 12)).toEqual({
			pattern: "pr-12-console.example.com/*",
			zone: "example.com",
		});
	});

	it("refuses a hostname that is not staging's", () => {
		for (const host of ["example.com", "stagingx.example.com", "shop.staging.example.com"]) {
			expect(() => previewRoute(host, 12), host).toThrow(/staging/);
			expect(() => previewRoute(host, 12)).toThrow(CloudflareContractError);
		}
	});

	it("passes a label of exactly 63 characters and refuses one of 64", () => {
		const route = previewRoute(`staging-${"a".repeat(57)}.example.com`, 12);
		expect(route.pattern.split(".")[0]).toHaveLength(63);
		expect(() => previewRoute(`staging-${"a".repeat(58)}.example.com`, 12)).toThrow(/64 characters.*at most 63/);
	});
});
