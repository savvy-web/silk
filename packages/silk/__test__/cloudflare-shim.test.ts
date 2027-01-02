/**
 * `@savvy-web/silk/cloudflare` is what an app's `cloudflare.config.ts` imports: `contract` and its two types, and
 * nothing else. The Cloudflare tools it works beside are optional peers of silk, so a repository with no Worker
 * installs none of them, and no source of silk imports one.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { contract as engineContract } from "@savvy-web/silk-engine/cloudflare";
import { describe, expect, it } from "vitest";
import * as shim from "../src/cloudflare/index.js";

const PKG_ROOT = resolve(import.meta.dirname, "..");

const TOOLS = [
	"@cloudflare/config",
	"@cloudflare/vite-plugin",
	"@cloudflare/vitest-plugin",
	"@cloudflare/workers-types",
	"cf",
	"wrangler",
];

interface Manifest {
	readonly exports: Record<string, string>;
	readonly dependencies?: Record<string, string>;
	readonly devDependencies?: Record<string, string>;
	readonly peerDependencies?: Record<string, string>;
	readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
}

const manifest = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8")) as Manifest;

describe("@savvy-web/silk/cloudflare", () => {
	it("exports the engine's contract and no other value", () => {
		expect(Object.keys(shim)).toEqual(["contract"]);
		expect(shim.contract).toBe(engineContract);
	});

	it("names contract, Contract and ContractInput in its source and nothing else", () => {
		const source = readFileSync(join(PKG_ROOT, "src/cloudflare/index.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
		const statements = code.split(";").flatMap((statement) => statement.trim() || []);
		expect(statements.sort()).toEqual([
			'export type { Contract, ContractInput } from "@savvy-web/silk-engine/cloudflare"',
			'export { contract } from "@savvy-web/silk-engine/cloudflare"',
		]);
	});

	it("is a subpath of silk", () => {
		expect(manifest.exports["./cloudflare"]).toBe("./src/cloudflare/index.ts");
	});
});

describe("the Cloudflare tools", () => {
	it.each(TOOLS)("%s is an optional peer from the cloudflare catalog, and nothing else", (name) => {
		expect(manifest.peerDependencies?.[name]).toBe("catalog:cloudflare:peers");
		expect(manifest.peerDependenciesMeta?.[name]).toEqual({ optional: true });
		expect(manifest.dependencies?.[name]).toBeUndefined();
		expect(manifest.devDependencies?.[name]).toBeUndefined();
	});

	it("are imported by no source file of silk", () => {
		const src = join(PKG_ROOT, "src");
		const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
		expect(files).toContain(join("cloudflare", "index.ts"));
		const specifiers = files.flatMap((file) =>
			[...readFileSync(join(src, file), "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"'\n]+)["']/g)].map(
				(match) => match[1] ?? "",
			),
		);
		expect(specifiers).toContain("@savvy-web/silk-engine/cloudflare");
		expect(specifiers.filter((specifier) => TOOLS.some((tool) => `${specifier}/`.startsWith(`${tool}/`)))).toEqual([]);
	});
});
