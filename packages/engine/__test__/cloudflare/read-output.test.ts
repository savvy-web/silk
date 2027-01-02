import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, layer } from "@effect/vitest";
import { CloudflareContract, checkOutput } from "@savvy-web/silk-core/cloudflare";
import { Effect } from "effect";
import { afterAll } from "vitest";
import { readOutput } from "../../src/cloudflare/index.js";

// Every case uses a real temporary directory. An in-memory volume is not enough proof that a link on a disk is seen
// as a link and never followed, and the reader must answer the same way over the disk a deploy runs on.
const temporary = mkdtempSync(join(tmpdir(), "read-output-"));
afterAll(() => rmSync(temporary, { recursive: true, force: true }));

const id = "11111111-2222-3333-4444-555555555555";
const domain = "staging.example.com";

const config = (extra: Record<string, unknown> = {}) => ({
	name: "shop-orders-staging",
	compatibilityDate: "2026-10-15",
	workersDev: false,
	previewUrls: false,
	domains: [domain],
	env: {
		TALLY: { type: "durable-object", worker: "shop-orders-staging", exportName: "Tally" },
		DB: { type: "d1", name: "shop-orders-staging", id },
	},
	exports: { Tally: { type: "durable-object", storage: "sqlite" } },
	manifest: {
		type: "complete",
		mainModule: "index.js",
		modules: { "index.js": { type: "esm" }, "index.js.map": { type: "sourcemap" } },
	},
	...extra,
});

/** A directory to deploy holding the build output of one app for staging, as `cf build` writes it. */
function built() {
	const directory = mkdtempSync(join(temporary, "output-"));
	const root = join(directory, "deploy");
	const output = join(root, ".cloudflare", "output");
	const worker = join(output, "v1", "workers", "default");
	mkdirSync(join(worker, "bundle"), { recursive: true });
	writeFileSync(
		join(output, "v1", "config.json"),
		JSON.stringify({
			producer: { name: "wrangler", version: "4.177.0" },
			buildContext: { isPreview: false, mode: "staging" },
		}),
	);
	writeFileSync(join(worker, "worker.config.json"), JSON.stringify(config()));
	writeFileSync(join(worker, "bundle", "index.js"), "export default { fetch() {} };");
	writeFileSync(join(worker, "bundle", "index.js.map"), "{}");
	return { directory, root, output, worker };
}

/** What the reader and then the contract's check say of a directory. */
const judged = (root: string) =>
	Effect.gen(function* () {
		const output = yield* readOutput(root);
		if (output.root === undefined || output.worker === undefined) return output.refusals;
		const refusals = checkOutput({
			contract: CloudflareContract.make({ prefix: "shop" }),
			app: "orders",
			siblings: ["orders", "invoices"],
			target: { environment: "staging" },
			bindings: { orders: { d1: { DB: { id, name: "shop-orders-staging" } } }, invoices: {} },
			hostnames: { orders: domain },
			root: output.root,
			worker: output.worker,
			assets: output.assets,
		});
		return [...output.refusals, ...refusals];
	});

const refusedText = (root: string) => Effect.map(judged(root), (refusals) => refusals.join("\n"));

/** A secret outside the output, which no refusal may show. */
const secret = (directory: string) => {
	writeFileSync(join(directory, "secret"), "SECRET_TOKEN_VALUE");
	return join(directory, "secret");
};

const relink = (path: string, target: string) => {
	rmSync(path, { recursive: true, force: true });
	symlinkSync(target, path);
};

layer(NodeServices.layer)("readOutput", (it) => {
	it.effect("reads a build output that matches the contract", () =>
		Effect.gen(function* () {
			const { root } = built();
			const output = yield* readOutput(root);
			assert.deepStrictEqual(output.refusals, []);
			assert.strictEqual(output.assets, false);
			assert.deepStrictEqual(output.worker, config());
			assert.deepStrictEqual(yield* judged(root), []);
		}),
	);

	it.effect("takes a path with a trailing slash", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* judged(`${built().root}//`), []);
		}),
	);

	it.effect("refuses a directory that is not there", () =>
		Effect.gen(function* () {
			const output = yield* readOutput(join(built().directory, "nowhere"));
			assert.deepStrictEqual(output.refusals, ["the directory to deploy must be a directory, and it is a nothing"]);
			assert.isUndefined(output.root);
			assert.isUndefined(output.worker);
		}),
	);

	it.effect("refuses a file that is a link, and shows none of its target", () =>
		Effect.gen(function* () {
			for (const path of [
				"v1/config.json",
				"v1/workers/default/worker.config.json",
				"v1/workers/default/bundle/index.js",
			]) {
				const { directory, output } = built();
				relink(join(output, path), secret(directory));
				const text = yield* refusedText(join(directory, "deploy"));
				assert.include(text, "it is a link", path);
				assert.notInclude(text, "SECRET", path);
			}
		}),
	);

	it.effect("refuses a directory on the way that is a link, even to a whole good one", () =>
		Effect.gen(function* () {
			for (const path of [
				".cloudflare",
				".cloudflare/output",
				".cloudflare/output/v1",
				".cloudflare/output/v1/workers",
				".cloudflare/output/v1/workers/default",
				".cloudflare/output/v1/workers/default/bundle",
			]) {
				const { root } = built();
				const good = built().root;
				relink(join(root, path), join(good, path));
				const refusals = yield* judged(root);
				assert.strictEqual(refusals.length, 1, path);
				assert.include(refusals[0], "it is a link", path);
			}
		}),
	);

	it.effect("refuses the directory to deploy when it is itself a link, with and without a trailing slash", () =>
		Effect.gen(function* () {
			const { directory, root } = built();
			const linked = join(directory, "linked");
			symlinkSync(root, linked);
			for (const path of [linked, `${linked}/`]) {
				assert.deepStrictEqual((yield* readOutput(path)).refusals, [
					"the directory to deploy must be a directory, and it is a link",
				]);
			}
		}),
	);

	it.effect("holds the bundle to exactly the manifest's modules", () =>
		Effect.gen(function* () {
			const extra = built();
			writeFileSync(join(extra.worker, "bundle", "stowaway.js"), "");
			assert.match(yield* refusedText(extra.root), /stowaway\.js.*not in the manifest/);

			const missing = built();
			rmSync(join(missing.worker, "bundle", "index.js.map"));
			assert.match(yield* refusedText(missing.root), /index\.js\.map.*bundle lacks/);
		}),
	);

	it.effect("refuses anything else in the output, a second Worker included", () =>
		Effect.gen(function* () {
			for (const path of ["v2", "v1/extra.json", "v1/workers/other", "v1/workers/default/.env"]) {
				const { root, output } = built();
				mkdirSync(join(output, path), { recursive: true });
				assert.include(yield* refusedText(root), "is not part of a build output", path);
			}
		}),
	);

	it.effect("refuses a file that is not JSON without quoting it", () =>
		Effect.gen(function* () {
			for (const path of ["v1/config.json", "v1/workers/default/worker.config.json"]) {
				const { root, output } = built();
				writeFileSync(join(output, path), "SECRET not json");
				const { refusals } = yield* readOutput(root);
				// An unread config has no manifest, so its bundle is then reported too.
				assert.strictEqual(refusals[0], `"${path}" is not readable JSON`, path);
				assert.notInclude(refusals.join("\n"), "SECRET", path);
			}
		}),
	);

	it.effect("refuses a JSON file that starts with a byte-order mark", () =>
		Effect.gen(function* () {
			const mark = String.fromCodePoint(0xfeff);
			for (const [path, body] of [
				["v1/config.json", readFileSync(join(built().output, "v1/config.json"), "utf8")],
				["v1/workers/default/worker.config.json", JSON.stringify(config())],
				["v1/workers/default/vinext-externals.json", JSON.stringify(["left-pad"])],
			] as const) {
				const { root, output } = built();
				writeFileSync(join(output, path), `${mark}${body}`);
				const { refusals } = yield* readOutput(root);
				assert.include(refusals, `"${path}" is not readable JSON`, path);
			}
		}),
	);

	it.effect("holds the directory to deploy to the output and nothing else", () =>
		Effect.gen(function* () {
			for (const path of [".env", "cloudflare.config.ts", "wrangler.json", ".cloudflare/state", ".cloudflare/.env"]) {
				const { root } = built();
				writeFileSync(join(root, path), "CLOUDFLARE_API_BASE_URL=http://example.com");
				assert.include(yield* refusedText(root), "may hold only", path);
			}
		}),
	);

	it.effect("writes a name from the output in a form that cannot be taken for a command", () =>
		Effect.gen(function* () {
			const { root, worker } = built();
			writeFileSync(join(worker, "bundle", "##[add-mask]x\n::error::forged"), "");
			const { refusals } = yield* readOutput(root);
			assert.isAbove(refusals.length, 0);
			for (const refusal of refusals) assert.notMatch(refusal, /\n|##\[|::/);
		}),
	);
});

/** A build output with static assets; `only` is an assets-only output, with no code. */
function withAssets(options: { only?: boolean } = {}) {
	const out = built();
	const assets = join(out.worker, "assets");
	mkdirSync(join(assets, "css"), { recursive: true });
	mkdirSync(join(assets, ".well-known"));
	writeFileSync(join(assets, "index.html"), "<!doctype html>");
	writeFileSync(join(assets, "css", "app@2.css"), "body{}");
	writeFileSync(join(assets, ".well-known", "security.txt"), "Contact: x");
	const base = config({ assets: { notFoundHandling: "single-page-application" } });
	const { exports: _exports, manifest: _manifest, env, ...plain } = base as ReturnType<typeof config>;
	const written = options.only
		? { ...plain, env: { ASSETS: { type: "assets" } } }
		: { ...base, env: { ASSETS: { type: "assets" }, ...env } };
	writeFileSync(join(out.worker, "worker.config.json"), JSON.stringify(written));
	if (options.only) rmSync(join(out.worker, "bundle"), { recursive: true });
	return { ...out, assets };
}

layer(NodeServices.layer)("readOutput over static assets", (it) => {
	it.effect("passes a Worker with static assets", () =>
		Effect.gen(function* () {
			const { root } = withAssets();
			assert.strictEqual((yield* readOutput(root)).assets, true);
			assert.deepStrictEqual(yield* judged(root), []);
		}),
	);

	it.effect("accepts an assets-only output, and nothing else without a manifest", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* judged(withAssets({ only: true }).root), []);

			// No manifest and no assets: nothing to run and nothing to serve.
			const empty = withAssets({ only: true });
			rmSync(empty.assets, { recursive: true });
			assert.isAbove((yield* judged(empty.root)).length, 0);

			// An assets binding with no assets directory to serve.
			const unserved = withAssets();
			rmSync(unserved.assets, { recursive: true });
			assert.include(yield* refusedText(unserved.root), "env.ASSETS");

			// A bundle beside an assets-only config: code no manifest describes.
			const stowaway = withAssets({ only: true });
			mkdirSync(join(stowaway.worker, "bundle"));
			writeFileSync(join(stowaway.worker, "bundle", "index.js"), "export default {};");
			assert.deepStrictEqual((yield* readOutput(stowaway.root)).refusals, [
				"bundle is in an output whose worker.config.json has no manifest",
			]);
		}),
	);

	it.effect("refuses a link in the assets, and an assets directory that is a link or a file", () =>
		Effect.gen(function* () {
			const leaked = withAssets();
			symlinkSync(secret(leaked.directory), join(leaked.assets, "leak.txt"));
			const text = yield* refusedText(leaked.root);
			assert.match(text, /leak\.txt.*must be a file or a directory, and it is a link/);
			assert.notInclude(text, "SECRET");

			const up = withAssets();
			symlinkSync(up.directory, join(up.assets, "up"));
			assert.match(yield* refusedText(up.root), /assets\/up.*it is a link/);

			const linked = withAssets();
			relink(linked.assets, withAssets().assets);
			assert.include(yield* refusedText(linked.root), "assets must be a directory, and it is a link");

			const plain = withAssets();
			rmSync(plain.assets, { recursive: true });
			writeFileSync(plain.assets, "");
			assert.include(yield* refusedText(plain.root), "assets must be a directory, and it is a file");
		}),
	);

	it.effect("refuses an unsafe asset name", () =>
		Effect.gen(function* () {
			for (const name of ["a b.html", "$(id).js", "évil.js", "x;y", "-", "~x"]) {
				const { root, assets } = withAssets();
				writeFileSync(join(assets, name), "");
				assert.include(yield* refusedText(root), "has a name outside", name);
			}
			// Three dots is a plain name, not a segment the path resolves.
			const dots = withAssets();
			writeFileSync(join(dots.assets, "..."), "");
			assert.deepStrictEqual(yield* judged(dots.root), []);
		}),
	);

	it.effect(
		"refuses more than 20,000 asset files and one larger than 25 MiB",
		() =>
			Effect.gen(function* () {
				const many = withAssets();
				mkdirSync(join(many.assets, "many"));
				// The three files already there make this 20,000 and then 20,001.
				for (let index = 0; index < 19_997; index++) writeFileSync(join(many.assets, "many", `${index}.txt`), "");
				assert.deepStrictEqual(yield* judged(many.root), []);
				writeFileSync(join(many.assets, "one-more.txt"), "");
				assert.deepStrictEqual(yield* judged(many.root), [
					"the assets hold 20001 files, and at most 20,000 are allowed",
				]);

				const big = withAssets();
				writeFileSync(join(big.assets, "big.bin"), "");
				truncateSync(join(big.assets, "big.bin"), 25 * 1024 * 1024 + 1);
				assert.match(yield* refusedText(big.root), /big\.bin.*25 MiB/);
				truncateSync(join(big.assets, "big.bin"), 25 * 1024 * 1024);
				assert.deepStrictEqual(yield* judged(big.root), []);
			}),
		120_000,
	);
});

/** A framework build: a partial manifest, whose every bundle file the deployer uploads, typed by its extension. */
function partial(files: Record<string, string> = {}, modules: Record<string, unknown> = {}) {
	const out = built();
	const { exports: _exports, ...plain } = config({ manifest: { type: "partial", mainModule: "index.js", modules } });
	writeFileSync(
		join(out.worker, "worker.config.json"),
		JSON.stringify({ ...plain, env: { DB: { type: "d1", name: "shop-orders-staging", id } } }),
	);
	rmSync(join(out.worker, "bundle", "index.js.map"));
	mkdirSync(join(out.worker, "bundle", "ssr"));
	writeFileSync(join(out.worker, "bundle", "ssr", "index.js"), "export {};");
	writeFileSync(join(out.worker, "bundle", "ssr", "index.js.map"), "{}");
	for (const [path, body] of Object.entries(files)) writeFileSync(join(out.worker, "bundle", path), body);
	return out;
}

layer(NodeServices.layer)("readOutput over a partial manifest", (it) => {
	it.effect("accepts one whose every file is a module type the contract has", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* judged(partial().root), []);
			assert.deepStrictEqual(yield* judged(partial({ "chunk-Ab_9.mjs": "" }).root), []);
			// rolldown's chunk names, and the one file a framework writes for its own build.
			assert.deepStrictEqual(yield* judged(partial({ "framework~index~page-B96.js": "" }).root), []);
			assert.deepStrictEqual(yield* judged(partial({ "vinext-server.json": "{}" }).root), []);
		}),
	);

	// The deployer infers only .js and .mjs (esm) and .map (sourcemap); anything else it would drop.
	it.effect("refuses an extra file of no known module type", () =>
		Effect.gen(function* () {
			for (const name of [
				"run.sh",
				"native.node",
				"noext",
				"page.html",
				"data.json",
				"lib.cjs",
				"x.wasm",
				"a.txt",
				"b.bin",
				"ssr/vinext-server.json",
			]) {
				assert.deepStrictEqual(yield* judged(partial({ [name]: "" }).root), [
					`"bundle/${name}" is not a .js, .mjs or .map module the deployer infers`,
				]);
			}
		}),
	);

	it.effect("refuses a missing main module, a listed one and an unknown listed type", () =>
		Effect.gen(function* () {
			const missing = partial();
			rmSync(join(missing.worker, "bundle", "index.js"));
			assert.match(yield* refusedText(missing.root), /main module index\.js is not a file in the bundle/);
			assert.include(yield* refusedText(partial({}, { "index.js": { type: "esm" } }).root), "manifest.mainModule");
			assert.include(yield* refusedText(partial({}, { "ssr/index.js": { type: "python" } }).root), "kind of module");
		}),
	);

	it.effect("refuses a bundle file whose name is not a plain module path", () =>
		Effect.gen(function* () {
			for (const name of ["a b.js", "$(id).js", "évil.js", "-flag.js", "x\\y.js", "~home.js"]) {
				const { refusals } = yield* readOutput(partial({ [name]: "" }).root);
				assert.deepStrictEqual(refusals, [
					"a bundle file has a name outside [A-Za-z0-9_@.+~-], a dot segment or a leading dash or tilde",
				]);
			}
		}),
	);

	it.effect("accepts vinext's externals list beside the config, and nothing else there", () =>
		Effect.gen(function* () {
			const externals = (worker: string, body: string) => writeFileSync(join(worker, "vinext-externals.json"), body);
			const ok = partial();
			externals(ok.worker, JSON.stringify(["left-pad", "@example/thing"]));
			assert.deepStrictEqual(yield* judged(ok.root), []);
			for (const body of ['{"run":"x"}', '["$(id)"]', '"x"', "[1]", "not json"]) {
				const bad = partial();
				externals(bad.worker, body);
				assert.include(yield* refusedText(bad.root), "vinext-externals.json", body);
			}
			const linked = partial();
			symlinkSync(join(ok.worker, "vinext-externals.json"), join(linked.worker, "vinext-externals.json"));
			assert.include(yield* refusedText(linked.root), "must be a file, and it is a link");
		}),
	);
});
