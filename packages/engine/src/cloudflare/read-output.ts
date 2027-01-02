// Reads the directory to deploy as data, for the job that holds the Cloudflare token, before the contract's check
// judges it. Every problem with its layout is a refusal.
//
// The output is a build's, and for a preview the build ran a pull request's code. So nothing in it is followed out of
// it: a symbolic link anywhere in it is refused, and the bundle must hold exactly the files the manifest lists (or, for
// a partial manifest, only files the deployer takes as modules). Text from it is repeated only quoted.

import { isObject, quoted } from "@savvy-web/silk-core/cloudflare";
import type { PlatformError } from "effect";
import { Effect, FileSystem, Path } from "effect";

/**
 * A directory to deploy, as data.
 *
 * @public
 */
export interface BuildOutput {
	/** `.cloudflare/output/v1/config.json` as parsed JSON, or `undefined` when it could not be read. */
	root: unknown;
	/** The Worker's `worker.config.json` as parsed JSON, or `undefined` when it could not be read. */
	worker: unknown;
	/** Whether the output holds a static assets directory, which has been walked. */
	assets: boolean;
	/** What is wrong with the directory's layout and files. */
	refusals: ReadonlyArray<string>;
}

/** The bounds on static assets: Cloudflare's own per-Worker limits. */
const MAX_ASSET_FILES = 20_000;
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
/** A bundle file a partial manifest leaves to the deployer: an extension it types as a module the contract has. */
const moduleExtension = /\.(?:m?js|map)$/;
/**
 * The bundle files a framework writes for its own build and the deployer never uploads (it infers only .js, .mjs and
 * .map: @cloudflare/build-output-utils' inferModuleType). Accepted at the bundle's root only, under these exact names.
 */
const buildData = ["vinext-server.json"];
/**
 * A bundle file's path: plain segments, none `.` or `..`, none starting with a dash or a tilde. A tilde inside a name
 * is how rolldown joins the modules a chunk holds (`framework~index-B96.js`).
 */
const bundleSegment = "[A-Za-z0-9_@.+][A-Za-z0-9_@.+~-]*";
const bundlePath = new RegExp(`^(?!.*(?:^|/)\\.{1,2}(?:/|$))${bundleSegment}(?:/${bundleSegment})*$`);
/** An npm package name, scoped or not. */
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
/**
 * One path segment of an asset: plain characters only, and no leading dash, so no name is read as anything but itself,
 * not even as a flag by a tool handed the path.
 */
const assetSegment = /^[A-Za-z0-9._@+][A-Za-z0-9._@+~-]*$/;

const workerDirectory = "v1/workers/default";
/** Keeps a leading byte-order mark, so a JSON file that starts with one is refused: `readFileString` would drop it. */
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Read a file the check is given as JSON. A file that starts with a byte-order mark is not one.
 *
 * @remarks
 * The failure may quote the file, which may not be the file it claims to be: do not print it.
 *
 * @public
 */
export const readJson = Effect.fn("Cloudflare.readJson")(function* (file: string) {
	const fs = yield* FileSystem.FileSystem;
	const bytes = yield* fs.readFile(file);
	return yield* Effect.try((): unknown => JSON.parse(utf8.decode(bytes)));
});

/**
 * Read the directory `cf deploy --prebuilt` will run in. It must hold `.cloudflare/output/` and nothing else: the
 * deploy also reads a `.env` and looks for a config file where it runs.
 *
 * @remarks
 * A layout that is wrong is a refusal, not a failure. The effect fails only when the file system does.
 *
 * @public
 */
export const readOutput: (
	directory: string,
) => Effect.Effect<BuildOutput, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> = Effect.fn(
	"Cloudflare.readOutput",
)(function* (directory: string) {
	const fs = yield* FileSystem.FileSystem;
	const { join } = yield* Path.Path;

	const refusals: string[] = [];
	let root: unknown;
	let config: unknown;
	let assets = false;
	const read = (): BuildOutput => ({ root, worker: config, assets, refusals });

	// Without a trailing slash, so a link at the path itself is seen as a link.
	const deploy = directory.replace(/\/+$/, "") || "/";
	const output = join(deploy, ".cloudflare", "output");

	/** What sits at a path, without following a symbolic link there. */
	const kindOf = (path: string) =>
		fs.lstat(path).pipe(
			Effect.map(({ type }) =>
				type === "SymbolicLink" ? "link" : type === "File" ? "file" : type === "Directory" ? "directory" : "other",
			),
			Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("nothing" as const)),
		);
	const expect = Effect.fnUntraced(function* (relative: string, kind: "file" | "directory") {
		const found = yield* kindOf(join(output, relative));
		if (found !== kind) refusals.push(`${quoted(relative)} must be a ${kind}, and it is a ${found}`);
		return found === kind;
	});
	const only = Effect.fnUntraced(function* (relative: string, names: ReadonlyArray<string>) {
		for (const entry of yield* fs.readDirectory(join(output, relative))) {
			if (!names.includes(entry)) refusals.push(`${quoted(join(relative, entry))} is not part of a build output`);
		}
	});
	const json = (relative: string) =>
		readJson(join(output, relative)).pipe(
			// The parser's message quotes the file, which may not be the file it claims to be.
			Effect.orElseSucceed(() => {
				refusals.push(`${quoted(relative)} is not readable JSON`);
				return undefined;
			}),
		);
	// The deploy directory holds .cloudflare/output and nothing else: no .env, no config file, no second output.
	const sole = Effect.fnUntraced(function* (path: string, name: string, label: string) {
		const found = yield* kindOf(path);
		if (found !== "directory") {
			refusals.push(`${label} must be a directory, and it is a ${found}`);
			return false;
		}
		for (const entry of yield* fs.readDirectory(path)) {
			if (entry !== name) refusals.push(`${quoted(entry)} is in ${label}, which may hold only ${name}`);
		}
		return true;
	});

	if (!(yield* sole(deploy, ".cloudflare", "the directory to deploy"))) return read();
	if (!(yield* sole(join(deploy, ".cloudflare"), "output", ".cloudflare"))) return read();
	const outputKind = yield* kindOf(output);
	if (outputKind !== "directory") {
		refusals.push(`.cloudflare/output must be a directory, and it is a ${outputKind}`);
		return read();
	}
	if (!(yield* expect("v1", "directory"))) return read();
	yield* only(".", ["v1"]);
	yield* only("v1", ["config.json", "workers"]);
	if (yield* expect("v1/config.json", "file")) root = yield* json("v1/config.json");
	if (!(yield* expect("v1/workers", "directory"))) return read();
	// One Worker per app: a second Worker in an output would be deployed unchecked.
	yield* only("v1/workers", ["default"]);
	if (!(yield* expect(workerDirectory, "directory"))) return read();
	yield* only(workerDirectory, ["worker.config.json", "bundle", "assets", "vinext-externals.json"]);
	const configFile = `${workerDirectory}/worker.config.json`;
	if (yield* expect(configFile, "file")) config = yield* json(configFile);

	// vinext's list of the packages its server bundle leaves external, for a standalone Node deployment. The deploy
	// never reads it; it is allowed only as a list of package names.
	const externalsFile = `${workerDirectory}/vinext-externals.json`;
	if ((yield* kindOf(join(output, externalsFile))) !== "nothing") {
		const externals = (yield* expect(externalsFile, "file")) ? yield* json(externalsFile) : undefined;
		const names =
			Array.isArray(externals) &&
			externals.length <= 1000 &&
			externals.every((name) => typeof name === "string" && packageName.test(name));
		if (!names) refusals.push("vinext-externals.json must be a list of package names");
	}

	// Static assets: real files with plain names, at most MAX_ASSET_FILES of at most MAX_ASSET_BYTES each. A link is
	// never followed, so nothing outside the output is uploaded.
	const assetsDirectory = join(output, workerDirectory, "assets");
	const assetsKind = yield* kindOf(assetsDirectory);
	if (assetsKind === "directory") {
		assets = true;
		let count = 0;
		const walk = (relative: string): Effect.Effect<void, PlatformError.PlatformError> =>
			Effect.gen(function* () {
				for (const entry of yield* fs.readDirectory(join(assetsDirectory, relative))) {
					const path = relative ? `${relative}/${entry}` : entry;
					if (!assetSegment.test(entry) || entry === "." || entry === "..") {
						refusals.push(
							`an asset in ${quoted(`assets/${relative}`)} has a name outside [A-Za-z0-9._@+~-] or starting with a dash or a tilde`,
						);
						continue;
					}
					const full = join(assetsDirectory, path);
					const kind = yield* kindOf(full);
					if (kind === "directory") yield* walk(path);
					else if (kind === "file") {
						count++;
						if (Number((yield* fs.lstat(full)).size) > MAX_ASSET_BYTES) {
							refusals.push(`${quoted(`assets/${path}`)} is larger than 25 MiB`);
						}
					} else refusals.push(`${quoted(`assets/${path}`)} must be a file or a directory, and it is a ${kind}`);
				}
			});
		yield* walk("");
		if (count > MAX_ASSET_FILES) refusals.push(`the assets hold ${count} files, and at most 20,000 are allowed`);
	} else if (assetsKind !== "nothing") {
		refusals.push(`assets must be a directory, and it is a ${assetsKind}`);
	}

	// The bundle holds exactly the manifest's modules, as real files. An assets-only output has neither.
	const bundle = `${workerDirectory}/bundle`;
	const manifested = isObject(config) && config.manifest !== undefined;
	if (!manifested && (yield* kindOf(join(output, bundle))) !== "nothing") {
		refusals.push("bundle is in an output whose worker.config.json has no manifest");
	}
	if (manifested && (yield* expect(bundle, "directory"))) {
		const files: string[] = [];
		const walk = (relative: string): Effect.Effect<void, PlatformError.PlatformError> =>
			Effect.gen(function* () {
				for (const entry of yield* fs.readDirectory(join(output, bundle, relative))) {
					const path = relative ? `${relative}/${entry}` : entry;
					const kind = yield* kindOf(join(output, bundle, path));
					if (kind === "directory") yield* walk(path);
					else if (kind === "file") files.push(path);
					else refusals.push(`${quoted(`bundle/${path}`)} must be a file, and it is a ${kind}`);
				}
			});
		yield* walk("");
		const declared = isObject(config) && isObject(config.manifest) ? config.manifest : undefined;
		const partial = declared?.type === "partial";
		const main = partial ? declared?.mainModule : undefined;
		const listed = new Set(isObject(declared?.modules) ? Object.keys(declared.modules) : []);
		const present = new Set(files);
		for (const file of files) {
			// Every name becomes a module name in the upload and can reach the deploy's log.
			if (!bundlePath.test(file)) {
				refusals.push("a bundle file has a name outside [A-Za-z0-9_@.+~-], a dot segment or a leading dash or tilde");
				continue;
			}
			if (listed.has(file)) continue;
			// A partial manifest leaves the deployer to upload every .js, .mjs and .map file, typed by its extension.
			if (!partial) refusals.push(`${quoted(`bundle/${file}`)} is not in the manifest`);
			else if (!moduleExtension.test(file) && !buildData.includes(file)) {
				refusals.push(`${quoted(`bundle/${file}`)} is not a .js, .mjs or .map module the deployer infers`);
			}
		}
		if (partial && (typeof main !== "string" || !present.has(main))) {
			refusals.push(`the manifest's main module ${quoted(String(main))} is not a file in the bundle`);
		}
		for (const module of listed) {
			if (!present.has(module)) refusals.push(`the manifest lists ${quoted(module)}, which the bundle lacks`);
		}
	}
	return read();
});
