import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

describe("@savvy-web/silk/changelog", () => {
	it("the changelog subpath resolves under require and import", async () => {
		expect(createRequire(import.meta.url).resolve("@savvy-web/silk/changelog")).toMatch(/changelog/);
		const module = (await import("@savvy-web/silk/changelog")) as {
			readonly default: { readonly getReleaseLine: unknown; readonly getDependencyReleaseLine: unknown };
		};
		expect(typeof module.default.getReleaseLine).toBe("function");
		expect(typeof module.default.getDependencyReleaseLine).toBe("function");
	});
});
