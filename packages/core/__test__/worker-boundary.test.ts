import { builtinModules } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { build } from "esbuild";

/**
 * `@savvy-web/silk-core` is the layer the Silk bot, a Cloudflare Worker, imports. Bundling its entry the way wrangler
 * does (platform neutral, the workerd conditions first) must resolve every import without reaching a Node built-in;
 * anything that needs one belongs in `@savvy-web/silk-engine`.
 */
const ENTRY = join(import.meta.dirname, "..", "src", "index.ts");
const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

describe("worker boundary", () => {
	it("core bundles for workerd with no Node built-in", async () => {
		const result = await build({
			entryPoints: [ENTRY],
			bundle: true,
			platform: "neutral",
			conditions: ["workerd", "worker", "browser"],
			mainFields: ["module", "main"],
			write: false,
			logLevel: "silent",
			metafile: true,
		}).then(
			(value) => ({ ok: true as const, value }),
			(error: { errors?: ReadonlyArray<{ text: string }> }) => ({ ok: false as const, errors: error.errors ?? [] }),
		);

		const texts = result.ok ? [] : result.errors.map((message) => message.text);
		expect(texts).toEqual([]);

		const inputs = result.ok ? Object.keys(result.value.metafile.inputs) : [];
		const reached = inputs.filter((input) => input.startsWith("node:") || NODE_BUILTINS.has(input));
		expect(reached).toEqual([]);
	});
});
