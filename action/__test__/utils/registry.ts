/**
 * Servers on this machine for the suite that publishes for real: a verdaccio registry, a stand-in for the two GitHub
 * services a publish asks, and a proxy that takes a job's identity for a registry.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * Every server listens on a free port of 127.0.0.1 and is closed with the enclosing scope. The registry keeps its
 * storage in a temporary directory of that scope, has one user and no uplink, and asks nothing of any other registry.
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, RequestListener, Server } from "node:http";
import { createServer, request as httpRequest } from "node:http";
import { Effect, FileSystem, Schema } from "effect";
import { runServer } from "verdaccio";

/** `server` listening on 127.0.0.1, and its address with no trailing slash. */
const listening = (server: Server) =>
	Effect.acquireRelease(
		Effect.callback<string>((resume) => {
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				resume(
					typeof address === "object" && address !== null
						? Effect.succeed(`http://127.0.0.1:${address.port}`)
						: Effect.die("no port"),
				);
			});
		}),
		() =>
			Effect.callback<void>((resume) => {
				server.close(() => resume(Effect.void));
				server.closeAllConnections();
			}),
	);

const serve = (listener: RequestListener) => listening(createServer(listener));

/** What a registry says of one version: the digest it states and the digest of the tarball it serves. */
interface Held {
	readonly stated: string;
	readonly served: string;
}

const Packument = Schema.Struct({
	"dist-tags": Schema.Record(Schema.String, Schema.String),
	versions: Schema.Record(
		Schema.String,
		Schema.Struct({ dist: Schema.Struct({ integrity: Schema.String, tarball: Schema.String }) }),
	),
});

/** A started registry, the token of its one user, and what it can be asked. */
export const startRegistry = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-verdaccio-" });
	const access = { access: "$all", publish: "$authenticated" };
	// JSON, which a YAML reader takes. No `proxy` on any pattern and no uplink: nothing is asked elsewhere.
	yield* fs.writeFileString(
		`${root}/config.yaml`,
		JSON.stringify({
			storage: `${root}/storage`,
			auth: { htpasswd: { file: `${root}/htpasswd`, max_users: 1 } },
			uplinks: {},
			packages: { "@*/*": access, "**": access },
			middlewares: { audit: { enabled: false } },
			web: { enable: false },
			log: { type: "stdout", format: "json", level: "fatal" },
		}),
	);
	const server = (yield* Effect.promise(() => runServer(`${root}/config.yaml`))) as Server;
	const url = yield* listening(server);
	const token = yield* Effect.promise(async () => {
		const response = await fetch(`${url}/-/user/org.couchdb.user:silk`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "silk", password: "silk-test-only" }),
		});
		return ((await response.json()) as { readonly token: string }).token;
	});

	const packument = (name: string) =>
		Effect.promise(async () => {
			const response = await fetch(`${url}/${encodeURIComponent(name)}`, { headers: { "cache-control": "no-cache" } });
			return response.status === 404 ? { "dist-tags": {}, versions: {} } : ((await response.json()) as unknown);
		}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Packument)), Effect.orDie);

	return {
		url,
		token,
		/** The versions of `name`, and what `latest` points at. */
		listed: (name: string) =>
			Effect.map(packument(name), (found) => ({
				versions: Object.keys(found.versions),
				latest: found["dist-tags"].latest,
			})),
		/** What the registry holds for a version, `undefined` when it has none. */
		held: (name: string, version: string) =>
			Effect.gen(function* () {
				const dist = (yield* packument(name)).versions[version]?.dist;
				if (dist === undefined) return undefined;
				const bytes = yield* Effect.promise(
					async () => new Uint8Array(await (await fetch(dist.tarball)).arrayBuffer()),
				);
				const served = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
				return { stated: dist.integrity, served } satisfies Held;
			}),
	};
});

/** One request a stand-in got. */
interface Asked {
	readonly method: string;
	readonly path: string;
	readonly authorization: string | undefined;
}

const asked = (request: IncomingMessage): Asked => ({
	method: request.method ?? "",
	path: request.url ?? "",
	authorization: request.headers.authorization,
});

/**
 * GitHub as a publish sees it: the artifact's redirect, the address it leads to, and the runner's id-token service,
 * which answers `identity`. `artifact` sets the zip the next download gets.
 */
export const startGitHub = (identity: string) =>
	Effect.gen(function* () {
		const requests: Array<Asked> = [];
		let zip: Uint8Array = new Uint8Array();
		const url = yield* serve((request, response) => {
			requests.push(asked(request));
			const path = request.url ?? "";
			if (path.startsWith("/repos/")) {
				response.writeHead(302, { location: `http://${request.headers.host}/blob` }).end();
			} else if (path === "/blob") {
				response.writeHead(200).end(zip);
			} else if (path.startsWith("/id-token")) {
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value: identity }));
			} else {
				response.writeHead(404).end();
			}
		});
		return {
			url,
			requests,
			artifact: (bytes: Uint8Array) => {
				zip = bytes;
			},
		};
	});

/** A registry path, as our own registry has one. */
export const IDENTITY_PATH = "/npm/~savvy";

/**
 * A registry that takes `bearer` to publish and for nothing else, in front of `upstream`: a write that carries it goes
 * on with `token`, a read that carries it is refused, and everything else goes on as it came. A path under
 * {@link IDENTITY_PATH} goes on without it, so the registry can be addressed with a path.
 */
export const startIdentityProxy = (upstream: string, token: string, bearer: string) =>
	Effect.gen(function* () {
		const requests: Array<Asked> = [];
		const url = yield* serve((request, response) => {
			requests.push(asked(request));
			const headers = { ...request.headers };
			if (headers.authorization === `Bearer ${bearer}`) {
				if (request.method !== "PUT") {
					response.writeHead(401, { "content-type": "application/json" }).end('{"error":"publish only"}');
					return;
				}
				headers.authorization = `Bearer ${token}`;
			}
			// The host header goes on as it came, so that the registry's tarball addresses lead back here.
			const path = (request.url ?? "").replace(IDENTITY_PATH, "");
			const forwarded = httpRequest(`${upstream}${path}`, { method: request.method, headers }, (answer) => {
				response.writeHead(answer.statusCode ?? 502, answer.headers);
				answer.pipe(response);
			});
			forwarded.on("error", () => response.writeHead(502).end());
			request.pipe(forwarded);
		});
		return { url, requests };
	});
