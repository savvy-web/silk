/**
 * A registry on this machine, for the suites that run the real pnpm.
 *
 * Helper code only, never a test.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Effect } from "effect";

/** A packument's `time`: `modified` is the newest publish, which pnpm trusts to skip the versions' own times. */
const timeOf = (versions: ReadonlyArray<readonly [string, string]>) =>
	Object.fromEntries([
		["created", versions[0]?.[1]],
		[
			"modified",
			versions
				.map(([, at]) => at)
				.sort()
				.at(-1),
		],
		...versions,
	]);

/** Each package's versions, and each version's files beside its `package.json`. */
export type Published = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;

/**
 * A registry serving `published` (name, version, files), listening until the scope closes; its address is answered.
 * `root` is where the tarballs are made, `asked` takes every path requested, and `publishedAt` gives a `name@version`
 * its publish time; the rest are long published.
 */
export const startRegistry = (
	root: string,
	published: Published,
	asked?: Array<string>,
	publishedAt: Readonly<Record<string, string>> = {},
) =>
	Effect.gen(function* () {
		const tarballs = new Map<string, Buffer>();
		for (const [name, versions] of Object.entries(published)) {
			for (const [version, files] of Object.entries(versions)) {
				const directory = `${root}/published/${name.replace("/", "-")}-${version}`;
				mkdirSync(`${directory}/package`, { recursive: true });
				writeFileSync(`${directory}/package/package.json`, JSON.stringify({ name, version }));
				for (const [file, text] of Object.entries(files)) writeFileSync(`${directory}/package/${file}`, text);
				execFileSync("tar", ["czf", `${directory}.tgz`, "-C", directory, "package"]);
				tarballs.set(`${name}/${version}`, readFileSync(`${directory}.tgz`));
			}
		}
		// Long before any release age pnpm may ask for.
		const old = "2020-01-01T00:00:00.000Z";
		let url = "";
		const server = createServer((request, response) => {
			const path = decodeURIComponent((request.url ?? "/").split("?")[0] ?? "").slice(1);
			asked?.push(path);
			const [name = "", tarball] = path.split("/-/");
			if (tarball !== undefined) {
				// The npm convention, which pnpm builds for itself from a lockfile that records no URL.
				const file = `${name.split("/").at(-1)}-`;
				const bytes = tarballs.get(`${name}/${tarball.slice(file.length).replace(/\.tgz$/, "")}`);
				response.writeHead(bytes === undefined ? 404 : 200);
				response.end(bytes);
				return;
			}
			const versions = Object.keys(published[name] ?? {});
			if (versions.length === 0) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end('{"error":"Not found"}');
				return;
			}
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					name,
					"dist-tags": { latest: versions.at(-1) },
					time: timeOf(versions.map((version) => [version, publishedAt[`${name}@${version}`] ?? old])),
					versions: Object.fromEntries(
						versions.map((version) => {
							const bytes = tarballs.get(`${name}/${version}`) as Buffer;
							const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
							return [
								version,
								{
									name,
									version,
									dist: { tarball: `${url}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, integrity },
								},
							];
						}),
					),
				}),
			);
		});
		yield* Effect.acquireRelease(
			Effect.callback<void>((resume) => {
				server.listen(0, "127.0.0.1", () => resume(Effect.void));
			}),
			() =>
				Effect.sync(() => {
					server.closeAllConnections();
					server.close();
				}),
		);
		const address = server.address();
		url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
		return url;
	});
