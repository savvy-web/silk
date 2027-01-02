/** A repository and a build output on a real disk, with invented names. */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const id = "11111111-2222-3333-4444-555555555555";
const domain = "staging.example.com";

/** A repository holding its contract file, both outputs, and app `orders`' build output for staging. */
export function repository(parent: string) {
	const directory = mkdtempSync(join(parent, "cloudflare-"));
	const contract = join(directory, "cloudflare.contract.jsonc");
	const bindings = join(directory, "bindings.json");
	const hostnames = join(directory, "hostnames.json");
	const root = join(directory, "deploy");
	const output = join(root, ".cloudflare", "output");
	const worker = join(output, "v1", "workers", "default");
	mkdirSync(join(worker, "bundle"), { recursive: true });
	writeFileSync(contract, '// the repository\'s list\n{ "prefix": "shop" }\n');
	writeFileSync(
		bindings,
		JSON.stringify({ orders: { d1: { DB: { id, name: "shop-orders-staging" } } }, invoices: {} }),
	);
	writeFileSync(hostnames, JSON.stringify({ orders: domain }));
	writeFileSync(
		join(output, "v1", "config.json"),
		JSON.stringify({
			producer: { name: "wrangler", version: "4.177.0" },
			buildContext: { isPreview: false, mode: "staging" },
		}),
	);
	const config = {
		name: "shop-orders-staging",
		compatibilityDate: "2026-10-15",
		workersDev: false,
		previewUrls: false,
		domains: [domain],
		env: { DB: { type: "d1", name: "shop-orders-staging", id } },
		manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" } } },
	};
	const workerConfig = join(worker, "worker.config.json");
	writeFileSync(workerConfig, JSON.stringify(config));
	writeFileSync(join(worker, "bundle", "index.js"), "export default { fetch() {} };");
	return { directory, contract, bindings, hostnames, root, worker, workerConfig, config };
}
