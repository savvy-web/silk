import { describe, expect, it } from "@effect/vitest";
import { Result } from "effect";
import type { Target } from "../../src/cloudflare/index.js";
import {
	CloudflareContract,
	CloudflareContractError,
	decodeContract,
	externalWorker,
	isListed,
} from "../../src/cloudflare/index.js";

const production: Target = { environment: "production" };
const staging: Target = { environment: "staging" };
const local: Target = { environment: "local" };
const preview: Target = { environment: "preview", pullRequest: 12 };

const entry = {
	app: "orders",
	binding: "LEDGER",
	production: { worker: "vault-api", entrypoint: "LedgerRpc" },
	staging: { worker: "vault-api", entrypoint: "StagingLedgerRpc" },
};

const text = `{ "prefix": "shop", "external": [{ "app": "orders", "binding": "LEDGER",
  "production": { "worker": "vault-api", "entrypoint": "LedgerRpc" },
  "staging": { "worker": "vault-api", "entrypoint": "StagingLedgerRpc" } }], "isolated": ["console"] }`;

const decoded = (input: string): CloudflareContract => Result.getOrThrow(decodeContract(input));

const refusal = (input: unknown): string => {
	const result = decodeContract(typeof input === "string" ? input : JSON.stringify(input));
	if (Result.isSuccess(result)) throw new Error(`expected a refusal of ${JSON.stringify(input)}`);
	expect(result.failure).toBeInstanceOf(CloudflareContractError);
	return result.failure.message;
};

const withEntry = (changes: Record<string, unknown>) => ({ prefix: "shop", external: [{ ...entry, ...changes }] });

describe("decodeContract", () => {
	it("reads the file", () => {
		const contract = decoded(text);
		expect(contract.prefix).toBe("shop");
		expect(contract.external).toEqual([entry]);
		expect(contract.isolated).toEqual(["console"]);
	});

	it("gives the lists that are left out no entries, and make does too", () => {
		for (const contract of [decoded('{ "prefix": "shop" }'), CloudflareContract.make({ prefix: "shop" })]) {
			expect(contract.external).toEqual([]);
			expect(contract.isolated).toEqual([]);
		}
	});

	it("takes comments and trailing commas", () => {
		expect(decoded('{\n // the shop\n "prefix": "shop", /* none */ "isolated": ["console",],\n }').isolated).toEqual([
			"console",
		]);
	});

	it("refuses text that is not JSONC", () => {
		expect(refusal("{ bad")).toMatch(/not valid JSONC/);
		expect(refusal("")).toMatch(/the contract file/);
		expect(refusal("[]")).toMatch(/the contract file/);
	});

	it("refuses two entries with the same app and binding, naming both", () => {
		const message = refusal({ prefix: "shop", external: [entry, entry] });
		expect(message).toContain("orders");
		expect(message).toContain("LEDGER");
	});

	it("takes the same binding for another app, and another binding for the same app", () => {
		const contract = decoded(
			JSON.stringify({
				prefix: "shop",
				external: [entry, { ...entry, app: "console" }, { ...entry, binding: "OTHER" }],
			}),
		);
		expect(contract.external).toHaveLength(3);
	});

	it("refuses an unknown field anywhere, naming it", () => {
		expect(refusal({ prefix: "shop", extra: 1 })).toContain("extra");
		expect(refusal(withEntry({ props: {} }))).toContain("external[0].props");
		expect(refusal(withEntry({ staging: { worker: "vault-api", props: {} } }))).toContain("external[0].staging.props");
	});

	it("says an unknown field is not one of the contract, with its name as written", () => {
		expect(refusal({ prefix: "shop", extra: 1 })).toBe("the contract file: extra: is not a field of the contract");
		expect(refusal({ prefix: "shop", "$comment (a, b)": 1 })).toBe(
			'the contract file: "$comment (a, b)": is not a field of the contract',
		);
	});

	it("still writes as codes what can end a name's quotes, its line, or start a command in a job's log", () => {
		const message = refusal({ prefix: "shop", '$a"\\::b ##[c]\n%é\u001b': 1 });
		expect(message).toBe(
			'the contract file: "$a\\u0022\\u005c\\u003a\\u003ab \\u0023\\u0023[c]\\u000a\\u0025\\u00e9\\u001b": is not a field of the contract',
		);
	});

	it("takes a $schema at the top and leaves it out of what it reads", () => {
		const contract = decoded('{ "$schema": "https://example.com/contract.json", "prefix": "shop" }');
		expect(contract).toEqual(CloudflareContract.make({ prefix: "shop" }));
		expect(Object.keys(contract)).not.toContain("$schema");
	});

	it("refuses a $schema that is not a string, or that is anywhere else", () => {
		expect(refusal({ $schema: 1, prefix: "shop" })).toBe('the contract file: "$schema": must be a string');
		expect(refusal({ $schema: null, prefix: "shop" })).toContain("must be a string");
		expect(refusal(withEntry({ $schema: "x" }))).toBe(
			'the contract file: "external[0].$schema": is not a field of the contract',
		);
	});

	it("refuses a reserved key", () => {
		expect(refusal('{ "prefix": "shop", "__proto__": {} }')).toContain("__proto__");
	});

	it("refuses a missing staging, and a preview that is not staging", () => {
		expect(refusal({ prefix: "shop", external: [{ ...entry, staging: undefined }] })).toContain("external[0].staging");
		expect(refusal(withEntry({ preview: "production" }))).toContain("external[0].preview");
		expect(refusal({})).toContain("prefix");
	});

	it("holds every name to its form, naming the field", () => {
		expect(refusal({ prefix: "Shop" })).toMatch(/prefix: must be lower-case/);
		expect(refusal({ prefix: "shop", isolated: ["Console"] })).toContain("isolated[0]");
		expect(refusal(withEntry({ app: "Orders" }))).toContain("external[0].app");
		expect(refusal(withEntry({ binding: "grants" }))).toContain("external[0].binding");
		expect(refusal(withEntry({ production: { worker: "Vault" } }))).toContain("external[0].production.worker");
		expect(refusal(withEntry({ production: { worker: "a".repeat(64) } }))).toContain("external[0].production.worker");
		expect(refusal(withEntry({ production: { worker: "vault-api", entrypoint: "not a class" } }))).toContain(
			"external[0].production.entrypoint",
		);
	});

	it("never lets a line of the file start a line of a message", () => {
		expect(refusal({ prefix: "shop", "x\n::warning::forged": 1 })).not.toContain("\n");
		expect(refusal(withEntry({ app: "x\n::warning::forged" }))).not.toContain("\n");
	});
});

describe("externalWorker", () => {
	const contract = decoded(text);

	it("gives each deployed environment its own Worker and entrypoint", () => {
		expect(externalWorker(contract, "orders", "LEDGER", production)).toEqual({
			worker: "vault-api",
			exportName: "LedgerRpc",
		});
		expect(externalWorker(contract, "orders", "LEDGER", staging)).toEqual({
			worker: "vault-api",
			exportName: "StagingLedgerRpc",
		});
	});

	it("gives a preview and a local build none", () => {
		expect(externalWorker(contract, "orders", "LEDGER", preview)).toBeUndefined();
		expect(externalWorker(contract, "orders", "LEDGER", local)).toBeUndefined();
	});

	it('gives them staging\'s when the entry holds "preview": "staging"', () => {
		const shared = decoded(JSON.stringify(withEntry({ preview: "staging" })));
		for (const target of [preview, local]) {
			expect(externalWorker(shared, "orders", "LEDGER", target)).toEqual({
				worker: "vault-api",
				exportName: "StagingLedgerRpc",
			});
		}
	});

	it("gives an app or a binding that is not listed none", () => {
		expect(externalWorker(contract, "console", "LEDGER", production)).toBeUndefined();
		expect(externalWorker(contract, "orders", "OTHER", production)).toBeUndefined();
		expect(externalWorker(contract, "orders", "constructor", production)).toBeUndefined();
	});

	it("leaves the export name out for the default export", () => {
		const plain = decoded(JSON.stringify(withEntry({ production: { worker: "vault-api" } })));
		expect(externalWorker(plain, "orders", "LEDGER", production)).toStrictEqual({ worker: "vault-api" });
	});
});

describe("isListed", () => {
	it("says whether the file lists a binding for an app", () => {
		const contract = decoded(text);
		expect(isListed(contract, "orders", "LEDGER")).toBe(true);
		expect(isListed(contract, "console", "LEDGER")).toBe(false);
		expect(isListed(contract, "orders", "OTHER")).toBe(false);
	});
});
