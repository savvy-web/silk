import { describe, expect, it } from "@effect/vitest";
import type { Target } from "../../src/cloudflare/index.js";
import {
	CloudflareContractError,
	checkNaming,
	noneProvided,
	own,
	providerOf,
	quoted,
	workerName,
} from "../../src/cloudflare/index.js";
import { reservedKey } from "../../src/cloudflare/names.js";

const production: Target = { environment: "production" };
const staging: Target = { environment: "staging" };
const local: Target = { environment: "local" };
const preview = (pullRequest: number): Target => ({ environment: "preview", pullRequest });

describe("workerName", () => {
	it("carries the bare name in production and the target's suffix elsewhere", () => {
		expect(workerName("shop", "orders", production)).toBe("shop-orders");
		expect(workerName("shop", "orders", staging)).toBe("shop-orders-staging");
		expect(workerName("shop", "orders", local)).toBe("shop-orders-local");
		expect(workerName("shop", "orders", preview(12))).toBe("shop-orders-pr-12");
	});

	it("passes a name of exactly 63 characters and refuses one of 64", () => {
		expect(workerName("shop", "a".repeat(58), production)).toHaveLength(63);
		expect(() => workerName("shop", "a".repeat(59), production)).toThrow(CloudflareContractError);
		expect(() => workerName("shop", "a".repeat(59), production)).toThrow(/64 characters.*at most 63/);
	});
});

describe("checkNaming", () => {
	it("passes a prefix, a directory and a target that can name a Worker", () => {
		expect(() => checkNaming("shop", "orders", preview(9_999_999))).not.toThrow();
	});

	it("refuses a prefix or a directory that is not lower-case, digits and dashes", () => {
		expect(() => checkNaming("Shop", "orders", staging)).toThrow(/the prefix Shop/);
		expect(() => checkNaming("shop", "Orders!", staging)).toThrow(/apps\/"Orders\\u0021": an app's directory/);
		expect(() => checkNaming("Shop", "orders", staging)).toThrow(CloudflareContractError);
	});

	it("refuses a name that ends as a target's suffix does", () => {
		for (const app of ["orders-staging", "console-pr-5", "thing-local", "staging", "x-preview"]) {
			expect(() => checkNaming("shop", app, staging), app).toThrow(/suffix/);
		}
		expect(() => checkNaming("shop-staging", "orders", staging)).toThrow(/suffix/);
	});

	it("refuses a preview without a pull request number", () => {
		for (const pullRequest of [0, 10_000_000, 1.5]) {
			expect(() => checkNaming("shop", "orders", preview(pullRequest))).toThrow(/pull request/);
		}
	});
});

describe("the helpers", () => {
	it("binds a preview to staging's resources", () => {
		expect(providerOf(preview(1))).toBe("staging");
		expect(providerOf(production)).toBe("production");
		expect(providerOf(local)).toBe("local");
	});

	it("never reads a property every object inherits", () => {
		expect(own<unknown>({}, "constructor")).toBeUndefined();
		expect(own({ a: 1 }, "a")).toBe(1);
	});

	it("passes a plain name and writes anything else as codes", () => {
		expect(quoted("env.DB[0]")).toBe("env.DB[0]");
		expect(quoted("a\n::warning::b")).toBe('"a\\u000a\\u003a\\u003awarning\\u003a\\u003ab"');
	});

	it("finds a reserved key wherever it is, with its path", () => {
		expect(reservedKey(JSON.parse('{"a":[{"__proto__":1}]}'))).toBe("a[0].__proto__");
		expect(reservedKey({ a: 1 })).toBeUndefined();
	});

	it("provides nothing of any kind", () => {
		expect(noneProvided).toEqual({ d1: {}, queues: {}, secrets: {}, kv: {}, rateLimits: {}, r2: {} });
	});
});
