import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = join(import.meta.dirname, "..", "src");

/**
 * The scanner is silk-core's (`packages/silk-core/__test__/utils/boundaries.ts`),
 * imported rather than copied so the two gates cannot drift. It is loaded by a
 * computed path because a static specifier outside this package trips tsc's
 * `rootDir` check (TS6059) under the shared base config; the manual signature
 * below is the one line that must follow the scanner if it changes.
 */
const SCANNER_PATH = join(import.meta.dirname, "..", "..", "core", "__test__", "utils", "boundaries.ts");
const { readsProcess, forbiddenSpecifiers } = (await import(pathToFileURL(SCANNER_PATH).href)) as {
	readonly readsProcess: (source: string) => boolean;
	readonly forbiddenSpecifiers: (source: string) => ReadonlyArray<string>;
};

/**
 * Host adapters: entry points invoked by foreign host processes (lint-staged,
 * markdownlint-cli2, commitlint) that supply no context of their own, so they
 * must read `process` themselves. `host/` is the same case for `cf build`, which
 * evaluates a Cloudflare config calling `contract()`: it holds only that read.
 * Skipped BY DIRECTORY NAME at the src root only; there is no per-file
 * allowlist. See CLAUDE.md.
 */
const HOST_ADAPTER_DIRS: ReadonlyArray<string> = ["lint", "commitlint", "host"];

const walkShared = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (dir === SRC_ROOT && entry.isDirectory() && HOST_ADAPTER_DIRS.includes(entry.name)) return [];
		const full = join(dir, entry.name);
		if (entry.isDirectory()) return walkShared(full);
		return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
	});

const walkAll = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => join(entry.parentPath, entry.name));

/**
 * Whether a line of code spells a control character as an escape (tab, newline
 * and CR have their own). rolldown prints most of them raw, and a NUL in a
 * committed bundle fails `savvy lint text`.
 */
const hasControlEscape = (source: string): boolean =>
	source
		.split("\n")
		.filter((line) => !/^\s*(?:\*|\/\*|\/\/)/.test(line))
		.some((line) => /(?<!\\)(?:\\\\)*\\(?:0(?!\d)|x[01][\da-f]|x7f|u00[01][\da-f]|u007f)/i.test(line));

const sources = (): ReadonlyArray<{ readonly path: string; readonly text: string }> =>
	walkShared(SRC_ROOT).map((f) => ({ path: relative(SRC_ROOT, f), text: readFileSync(f, "utf8") }));

describe("@savvy-web/silk-engine boundary", () => {
	it("control: shared src/ was found and is not empty", () => {
		// An empty walk would green the gate below vacuously.
		expect(sources().length).toBeGreaterThan(10);
	});

	it("control: the host-adapter carve-out is exactly lint/, commitlint/ and host/, and all exist", () => {
		const topLevel = readdirSync(SRC_ROOT, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name);
		for (const dir of HOST_ADAPTER_DIRS) expect(topLevel).toContain(dir);
		expect(sources().some((s) => HOST_ADAPTER_DIRS.some((dir) => s.path.startsWith(`${dir}/`)))).toBe(false);
		// host/ is narrow on purpose: one module, so nothing else hides from the gate beside it.
		expect(readdirSync(join(SRC_ROOT, "host"))).toEqual(["environment.ts"]);
	});

	it("only cloudflare/contract.ts imports from host/, so a shared module cannot read the host through it", () => {
		const importers = walkAll(SRC_ROOT)
			.filter((f) => /(?:from\s+|import\s*\(\s*|import\s+)["'][^"']*\/host\//.test(readFileSync(f, "utf8")))
			.map((f) => relative(SRC_ROOT, f));
		expect(importers).toEqual(["cloudflare/contract.ts"]);
	});

	it("no shared-program file under src/ reads `process` — there is no file allowlist", () => {
		const offenders = sources()
			.filter((s) => readsProcess(s.text))
			.map((s) => s.path);
		expect(offenders).toEqual([]);
	});

	it("no shared-program file under src/ imports the `process`/`node:process` specifier", () => {
		const offenders = sources()
			.filter((s) => forbiddenSpecifiers(s.text).some((spec) => spec === "process" || spec === "node:process"))
			.map((s) => s.path);
		expect(offenders).toEqual([]);
	});

	it("no file under src/ writes a control character as an escape, which a bundler prints raw", () => {
		const offenders = walkAll(SRC_ROOT)
			.filter((f) => hasControlEscape(readFileSync(f, "utf8")))
			.map((f) => relative(SRC_ROOT, f));
		expect(offenders).toEqual([]);
	});

	it("control: the escape check fires on code, and not on a comment or an escaped backslash", () => {
		expect(hasControlEscape("const key = `a\\0b`;")).toBe(true);
		expect(hasControlEscape('const esc = "\\u001b[0m";')).toBe(true);
		expect(hasControlEscape(" * joined as `a\\0b`")).toBe(false);
		expect(hasControlEscape('const hint = "write it as \\\\0";')).toBe(false);
	});

	it("control: the specifier check fires on a `node:process` import", () => {
		expect(forbiddenSpecifiers('import { cwd } from "node:process";')).toContain("node:process");
	});

	describe("the gate can fail (positive controls)", () => {
		it.each([
			"const x = process.env.X;",
			'const x = process["env"];',
			"const { env } = process;",
			"const cwd = globalThis.process.cwd();",
			["const s = `$", "{process.cwd()}`;"].join(""),
		])("catches a process read: %j", (src) => {
			expect(readsProcess(src)).toBe(true);
		});
	});

	describe("the gate does not fire on mentions that are not code (negative controls)", () => {
		it.each([
			"// defaults to process.cwd()",
			"/** Reads `process.env.CI` upstream. */",
			'const hint = "set process.env.X first";',
		])("ignores %j", (src) => {
			expect(readsProcess(src)).toBe(false);
		});
	});
});
