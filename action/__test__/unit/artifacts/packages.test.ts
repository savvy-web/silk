import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { NpmRegistry } from "@effected/npm";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { TestConsole } from "effect/testing";
import { packPackages } from "../../../src/artifacts/packages.js";
import { PackagesDocument } from "../../../src/contract/packages.js";
import { PackagesSource } from "../../../src/contract/plan.js";
import { captureLogger } from "../../utils/doubles.js";
import type { BuiltPackage } from "../../utils/packing.js";
import { HOST, NPM, NPM_ERROR, RUNNER_OS, RUNTIMES, stageNpm, writeBuild } from "../../utils/packing.js";

const COMMIT = "0123456789012345678901234567890123456789";

/** A registry's answer for one packument: a status, or the versions it has. */
type Answer = number | ReadonlyArray<string>;

interface Arrangement {
	/** What is built; the source lists each of them unless `source` says otherwise. */
	readonly built: ReadonlyArray<BuiltPackage>;
	readonly source?: ReadonlyArray<{ readonly name: string; readonly version: string; readonly path: string }>;
	readonly dryRun?: true;
	/** Keyed by the package's name; absent is a registry that has the package without this version. */
	readonly registry?: Readonly<Record<string, Answer>>;
	/** The status a registry gives for one version, keyed `<name>@<version>`; absent is a registry that has it. */
	readonly versions?: Readonly<Record<string, number>>;
	readonly prepare?: (workspace: string) => Effect.Effect<void, unknown, FileSystem.FileSystem>;
	readonly environment?: Readonly<Record<string, string>>;
}

const sha256 = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

const packed = <A>(
	arrangement: Arrangement,
	check: (run: {
		readonly result: Effect.Success<ReturnType<typeof packPackages>>;
		readonly runs: Effect.Success<Effect.Success<typeof stageNpm>["runs"]>;
		readonly installs: Effect.Success<typeof stageNpm>["installs"];
		readonly binDir: string;
		readonly workspace: string;
		readonly temp: string;
		readonly requests: ReadonlyArray<string>;
		readonly log: string;
		/** What was written to the console outside the logger. */
		readonly printed: ReadonlyArray<string>;
	}) => A,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-pack-" }));
			const workspace = `${root}/workspace`;
			const temp = `${root}/temp`;
			yield* fs.makeDirectory(workspace);
			yield* fs.makeDirectory(temp);
			yield* writeBuild(workspace, arrangement.built);
			if (arrangement.prepare !== undefined) yield* arrangement.prepare(workspace);
			const npm = yield* stageNpm;
			const requests: Array<string> = [];
			const http = Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make((request, url) =>
					Effect.sync(() => {
						requests.push(url.href);
						const [name = "", version] = url.pathname.slice(1).split("/").map(decodeURIComponent);
						// The route of one version, which a requirement is looked up on.
						if (version !== undefined) {
							const status = arrangement.versions?.[`${name}@${version}`] ?? 200;
							return HttpClientResponse.fromWeb(
								request,
								status === 200 ? Response.json({ name, version }) : new Response("{}", { status }),
							);
						}
						const answer = arrangement.registry?.[name] ?? ["0.0.1"];
						return HttpClientResponse.fromWeb(
							request,
							typeof answer === "number"
								? new Response("{}", { status: answer })
								: Response.json({ name, versions: Object.fromEntries(answer.map((version) => [version, {}])) }),
						);
					}),
				),
			);
			const lines: Array<{ level: string; message: string }> = [];
			const source = new PackagesSource({
				kind: "packages",
				npm: NPM,
				packages: arrangement.source ?? arrangement.built.map(({ name, version, path }) => ({ name, version, path })),
				...(arrangement.dryRun === undefined ? {} : { dryRun: true }),
			});
			const result = yield* packPackages(source, {
				workspace,
				commit: COMMIT,
				tempDirectory: temp,
				environment: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: root,
					...arrangement.environment,
				},
				os: RUNNER_OS,
				host: HOST,
				runtimes: RUNTIMES,
			}).pipe(
				Effect.provide(Layer.mergeAll(npm.layer, NpmRegistry.layer.pipe(Layer.provide(http)), captureLogger(lines))),
			);
			return check({
				result,
				runs: yield* npm.runs,
				installs: npm.installs,
				binDir: npm.binDir,
				workspace,
				temp,
				requests,
				log: lines.map((line) => line.message).join("\n"),
				printed: (yield* TestConsole.logLines).map(String),
			});
		}),
	).pipe(
		Effect.provide(
			Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, FetchHttpClient.layer, TestConsole.layer),
		),
	);

const CLI: BuiltPackage = { path: "packages/cli", name: "@okfit/cli", version: "0.26.0" };

const reasons = (result: Effect.Success<ReturnType<typeof packPackages>>) =>
	result.outcomes.map((outcome) => `${outcome.name}:${outcome.conclusion}:${outcome.reason ?? ""}`);

const indexed = (result: Effect.Success<ReturnType<typeof packPackages>>) => {
	assert.isDefined(result.document, `no index: ${reasons(result).join(" ")}`);
	return result.document?.packages ?? [];
};

/** A package that requires `siblings` of the repository, which the release does not carry. */
const needing = (name: string, siblings: ReadonlyArray<string>): BuiltPackage => ({
	path: name,
	name,
	version: "1.0.0",
	source: { dependencies: Object.fromEntries(siblings.map((sibling) => [sibling, "workspace:*"])) },
	built: { dependencies: Object.fromEntries(siblings.map((sibling) => [sibling, "*"])) },
});

/** Links each sibling at the workspace's root, as an install does. */
const installed = (siblings: Readonly<Record<string, string>>) => (workspace: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		for (const [name, version] of Object.entries(siblings)) {
			const directory = `${workspace}/node_modules/${name}`;
			yield* fs.makeDirectory(directory, { recursive: true });
			yield* fs.writeFileString(`${directory}/package.json`, JSON.stringify({ name, version }));
		}
	});

describe("packPackages", () => {
	it.live("makes a package's four files under today's names and indexes them", () =>
		packed({ built: [CLI] }, ({ result }) => {
			assert.deepStrictEqual(reasons(result), ["@okfit/cli:packed:"]);
			const [only] = indexed(result);
			assert.isDefined(only);
			if (only === undefined) return;
			assert.deepStrictEqual(
				only.files.map((file) => file.file),
				[
					"okfit-cli-0.26.0.npm.tgz",
					"okfit-cli-0.26.0.npm.sbom.json",
					"okfit-cli-0.26.0.npm.api.json",
					"okfit-cli-0.26.0.npm.meta.tgz",
				],
			);
			for (const file of only.files) {
				assert.strictEqual(file.sha256, sha256(`${result.directory}/${file.file}`), file.file);
				assert.strictEqual(file.size, readFileSync(`${result.directory}/${file.file}`).length, file.file);
			}
			const tarball = `${result.directory}/okfit-cli-0.26.0.npm.tgz`;
			assert.deepStrictEqual(only.targets, [
				{
					name: "@okfit/cli",
					registry: "https://registry.npmjs.org",
					access: "public",
					provenance: true,
					file: "okfit-cli-0.26.0.npm.tgz",
					sha256: sha256(tarball),
					integrity: `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`,
				},
			]);
			assert.strictEqual(result.document?.commit, COMMIT);
			// What it writes is what the published document says an index is.
			Schema.decodeUnknownSync(PackagesDocument, { onExcessProperty: "error" })(
				Schema.encodeSync(PackagesDocument)(result.document as PackagesDocument),
			);
		}),
	);

	it.live("puts the SBOM in the documentation bundle and points its manifest at it", () =>
		packed(
			{
				built: [{ ...CLI, built: { dependencies: { effect: "4.2.2" }, optionalDependencies: { ink: "^8.0.0" } } }],
			},
			({ result, workspace, temp }) => {
				const archive = `${result.directory}/okfit-cli-0.26.0.npm.meta.tgz`;
				const read = (entry: string): string => execFileSync("tar", ["-xzOf", archive, entry], { encoding: "utf8" });
				assert.deepStrictEqual(JSON.parse(read("meta/bundle.json")), {
					spec: 1,
					registries: [],
					sbom: { path: "cli.sbom.json", format: "cyclonedx-json" },
				});
				const sbom = readFileSync(`${result.directory}/okfit-cli-0.26.0.npm.sbom.json`, "utf8");
				assert.strictEqual(read("meta/cli.sbom.json"), sbom);
				const document = JSON.parse(sbom) as {
					readonly metadata: { readonly component: { readonly purl: string }; readonly timestamp?: string };
					readonly components: ReadonlyArray<{ readonly purl: string }>;
				};
				assert.strictEqual(document.metadata.component.purl, "pkg:npm/%40okfit/cli@0.26.0");
				assert.deepStrictEqual(
					document.components.map((component) => component.purl),
					["pkg:npm/effect@4.2.2", "pkg:npm/ink@^8.0.0"],
				);
				// Reproducible: no time of its own.
				assert.isUndefined(document.metadata.timestamp);
				// The build's own folder is left as it was.
				assert.deepStrictEqual(
					execFileSync("ls", [`${workspace}/packages/cli/dist/prod/npm/meta`], { encoding: "utf8" })
						.split("\n")
						.sort(),
					["", "bundle.json", "cli.api.json"],
				);
				assert.isTrue(result.directory.startsWith(temp));
			},
		),
	);

	it.live("makes no API or documentation file for a package without a meta folder", () =>
		packed({ built: [{ ...CLI, meta: false }] }, ({ result }) => {
			assert.deepStrictEqual(
				indexed(result)[0]?.files.map((file) => file.file),
				["okfit-cli-0.26.0.npm.tgz", "okfit-cli-0.26.0.npm.sbom.json"],
			);
		}),
	);

	it.live("packs with the pinned npm, in an empty directory with empty configuration", () =>
		packed(
			{
				built: [CLI],
				environment: {
					npm_config_registry: "https://elsewhere.example.test",
					NPM_CONFIG_REGISTRY: "https://elsewhere.example.test",
					INPUT_TOKEN: "t",
					ACTIONS_RUNTIME_TOKEN: "r",
					KEPT: "yes",
				},
			},
			({ runs, installs, binDir, workspace }) => {
				assert.deepStrictEqual(
					installs.map((call) => [call.pin, call.options]),
					[[`npm@${NPM.version}+${NPM.integrity}`, { allowAmbient: false }]],
				);
				assert.strictEqual(runs.length, 1);
				const [run] = runs;
				if (run === undefined) return;
				const directory = `${workspace}/packages/cli/dist/prod/npm/pkg`;
				assert.deepStrictEqual(run.argv.slice(0, 3), ["pack", "--json", directory]);
				assert.deepStrictEqual(run.held, []);
				assert.notInclude(run.cwd, "/workspace");
				assert.strictEqual(run.userconfig, "");
				assert.strictEqual(run.globalconfig, "");
				assert.strictEqual(run.path[0], binDir);
				assert.strictEqual(run.path[1], RUNTIMES[0]?.binDir);
				assert.deepStrictEqual(run.variables, { KEPT: "yes" });
			},
		),
	);

	it.live("packs a group once for the two registries bound to it, which share a digest", () =>
		packed(
			{
				built: [
					{
						...CLI,
						targets: [{ id: "npm" }, { id: "company", group: "npm", registry: "https://npm.example.test/" }],
					},
				],
			},
			({ result, runs }) => {
				assert.strictEqual(runs.length, 1);
				const [only] = indexed(result);
				assert.deepStrictEqual(
					only?.targets.map((target) => [target.registry, target.file, target.provenance]),
					[
						["https://registry.npmjs.org", "okfit-cli-0.26.0.npm.tgz", true],
						["https://npm.example.test/", "okfit-cli-0.26.0.npm.tgz", false],
					],
				);
				assert.strictEqual(only?.targets[0]?.sha256, only?.targets[1]?.sha256);
				assert.strictEqual(only?.files.filter((file) => file.file.endsWith(".0.npm.tgz")).length, 1);
			},
		),
	);

	it.live("packs two groups twice, each under its own name, with the access and provenance the manifest says", () =>
		packed(
			{
				built: [
					{
						...CLI,
						source: {
							publishConfig: {
								access: "restricted",
								targets: { npm: { provenance: false }, github: true },
							},
						},
						targets: [{ id: "npm" }, { id: "github", registry: "https://npm.pkg.github.com" }],
					},
				],
			},
			({ result, runs }) => {
				assert.strictEqual(runs.length, 2);
				const [only] = indexed(result);
				assert.deepStrictEqual(
					only?.targets.map((target) => [target.file, target.access, target.provenance]),
					[
						["okfit-cli-0.26.0.npm.tgz", "restricted", false],
						["okfit-cli-0.26.0.github.tgz", "restricted", true],
					],
				);
				assert.strictEqual(only?.files.length, 8);
			},
		),
	);

	it.live("fills dependsOn and requires from the built manifest, and orders a dependency first", () =>
		packed(
			{
				built: [
					{
						...CLI,
						source: {
							dependencies: { "@okfit/core": "workspace:*", "@okfit/engine": "workspace:*", effect: "catalog:x" },
							peerDependencies: { "@okfit/profiles": "workspace:^" },
							devDependencies: { "@okfit/tools": "workspace:*" },
						},
						built: {
							dependencies: { "@okfit/core": "0.22.0", "@okfit/engine": "0.32.0", effect: "4.2.2" },
							peerDependencies: { "@okfit/profiles": "^0.18.0" },
						},
					},
					{ path: "packages/core", name: "@okfit/core", version: "0.22.0" },
				],
				prepare: (workspace) =>
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						// A sibling as an install links it: beside the package, and at the workspace's root.
						for (const [directory, name, version] of [
							[`${workspace}/packages/cli/node_modules/@okfit/engine`, "@okfit/engine", "0.32.0"],
							[`${workspace}/node_modules/@okfit/profiles`, "@okfit/profiles", "0.18.0"],
						] as const) {
							yield* fs.makeDirectory(directory, { recursive: true });
							yield* fs.writeFileString(`${directory}/package.json`, JSON.stringify({ name, version }));
						}
					}),
			},
			({ result }) => {
				const packages = indexed(result);
				assert.deepStrictEqual(
					packages.map((each) => each.name),
					["@okfit/core", "@okfit/cli"],
				);
				assert.deepStrictEqual(packages[1]?.dependsOn, ["@okfit/core"]);
				assert.deepStrictEqual(packages[1]?.requires, [
					{ name: "@okfit/engine", version: "0.32.0" },
					{ name: "@okfit/profiles", version: "0.18.0" },
				]);
				assert.deepStrictEqual(reasons(result), ["@okfit/cli:packed:", "@okfit/core:packed:"]);
			},
		),
	);

	it.live("says version-differs for another version, another name or no manifest", () =>
		packed(
			{
				built: [CLI, { path: "packages/other", name: "other", version: "1.0.0" }],
				source: [
					{ name: "@okfit/cli", version: "0.27.0", path: "packages/cli" },
					{ name: "another", version: "1.0.0", path: "packages/other" },
					{ name: "gone", version: "1.0.0", path: "packages/gone" },
				],
			},
			({ result, runs }) => {
				assert.deepStrictEqual(reasons(result), [
					"@okfit/cli:failed:version-differs",
					"another:failed:version-differs",
					"gone:failed:version-differs",
				]);
				assert.isUndefined(result.document);
				assert.strictEqual(runs.length, 0);
			},
		),
	);

	it.live("says version-differs when the build still holds another version", () =>
		packed({ built: [{ ...CLI, built: { version: "0.25.0" } }] }, ({ result }) => {
			assert.deepStrictEqual(reasons(result), ["@okfit/cli:failed:version-differs"]);
		}),
	);

	it.live("says not-built without a targets.json, a readable one or the directory it names", () =>
		packed(
			{
				built: [
					{ path: "a", name: "a", version: "1.0.0", targets: null },
					{ path: "b", name: "b", version: "1.0.0" },
					{ path: "c", name: "c", version: "1.0.0" },
					{ path: "d", name: "d", version: "1.0.0", targets: [{ id: "npm", releases: "sometimes" }] },
				],
				prepare: (workspace) =>
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						yield* fs.writeFileString(`${workspace}/b/dist/prod/targets.json`, "{");
						yield* fs.remove(`${workspace}/c/dist/prod/npm/pkg`, { recursive: true });
					}),
			},
			({ result }) => {
				assert.deepStrictEqual(reasons(result), [
					"a:failed:not-built",
					"b:failed:not-built",
					"c:failed:not-built",
					"d:failed:not-built",
				]);
			},
		),
	);

	it.live("says no-target with no target, none that takes the version, or only a private build", () =>
		packed(
			{
				built: [
					{ path: "a", name: "a", version: "1.0.0", targets: [] },
					{ path: "b", name: "b", version: "1.0.0", targets: [{ id: "npm", releases: "prerelease" }] },
					{ path: "c", name: "c", version: "1.0.0", built: { private: true } },
					{
						path: "d",
						name: "d",
						version: "1.0.0",
						source: { publishConfig: { targets: { npm: { releases: "prerelease" } } } },
					},
				],
			},
			({ result, runs }) => {
				assert.deepStrictEqual(reasons(result), [
					"a:failed:no-target",
					"b:failed:no-target",
					"c:failed:no-target",
					"d:failed:no-target",
				]);
				assert.strictEqual(runs.length, 0);
			},
		),
	);

	it.live("says not-packed when npm fails, prints npm's text past the logger, and goes on to the next package", () =>
		packed(
			{
				built: [
					{ path: "a", name: "a", version: "1.0.0", files: { "PACK-FAILS": "" } },
					{ path: "b", name: "b", version: "1.0.0" },
				],
			},
			({ result, log, printed }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:not-packed", "b:packed:"]);
				assert.isUndefined(result.document);
				// One warning annotation for a person, and never through Effect's logger, which spans record.
				const annotation = printed.filter((line) => line.includes(NPM_ERROR));
				assert.strictEqual(annotation.length, 1);
				assert.match(annotation[0] ?? "", /^::warning::npm could not pack a:/u);
				assert.notInclude(log, NPM_ERROR);
				assert.notInclude(JSON.stringify(result.outcomes), "distinctive");
			},
		),
	);

	it.live("still prints what npm said when it was killed before it ended", () =>
		packed(
			{ built: [{ path: "a", name: "a", version: "1.0.0", files: { "PACK-KILLED": "" } }] },
			({ result, log, printed }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:not-packed"]);
				assert.strictEqual(printed.filter((line) => line.includes(NPM_ERROR)).length, 1);
				assert.notInclude(log, NPM_ERROR);
			},
		),
	);

	// `latest` too: npm's guard against moving `latest` back is off whenever the manifest names a tag at all.
	for (const tag of ["next", "latest"]) {
		it.live(`says not-packed for a built manifest whose publishConfig sets the tag ${tag}, and why in the log`, () =>
			packed({ built: [{ ...CLI, built: { publishConfig: { tag } } }] }, ({ result, log }) => {
				assert.deepStrictEqual(reasons(result), ["@okfit/cli:failed:not-packed"]);
				assert.include(log, "publishConfig.tag");
			}),
		);
	}

	it.live("says not-packed for two byte groups going to one registry, which the index cannot hold", () =>
		packed({ built: [{ ...CLI, targets: [{ id: "npm" }, { id: "github" }] }] }, ({ result }) => {
			assert.deepStrictEqual(reasons(result), ["@okfit/cli:failed:not-packed"]);
		}),
	);

	it.live("says cycle for the packages of a circle of dependencies and names them all", () =>
		packed(
			{
				built: [
					{ path: "a", name: "a", version: "1.0.0", built: { dependencies: { b: "1.0.0" } } },
					{ path: "b", name: "b", version: "1.0.0", built: { optionalDependencies: { a: "1.0.0" } } },
					{ path: "c", name: "c", version: "1.0.0", built: { dependencies: { a: "1.0.0" } } },
				],
			},
			({ result }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:cycle", "b:failed:cycle", "c:packed:"]);
				assert.isUndefined(result.document);
			},
		),
	);

	/** The index's packages as name and `dependsOn`, in its order. */
	const order = (result: Effect.Success<ReturnType<typeof packPackages>>) =>
		indexed(result).map((each) => [each.name, each.dependsOn]);

	const pair = (name: string, built: Readonly<Record<string, unknown>>): BuiltPackage => ({
		path: name,
		name,
		version: "1.0.0",
		built,
	});

	it.live("is not blocked by a plugin that peers on the host that depends on it", () =>
		packed(
			{
				built: [
					pair("host", { dependencies: { plugin: "1.0.0" } }),
					pair("plugin", { peerDependencies: { host: "^1.0.0" } }),
				],
			},
			({ result }) => {
				assert.deepStrictEqual(order(result), [
					["plugin", []],
					["host", ["plugin"]],
				]);
			},
		),
	);

	it.live("is not blocked by two packages that peer on each other", () =>
		packed(
			{
				built: [pair("a", { peerDependencies: { b: "^1.0.0" } }), pair("b", { peerDependencies: { a: "^1.0.0" } })],
			},
			({ result }) => {
				assert.deepStrictEqual(order(result), [
					["b", []],
					["a", ["b"]],
				]);
			},
		),
	);

	it.live("drops an optional peer before a required one, and logs the two names", () =>
		packed(
			{
				built: [
					pair("a", { peerDependencies: { b: "^1.0.0" }, peerDependenciesMeta: { b: { optional: true } } }),
					pair("b", { peerDependencies: { a: "^1.0.0" } }),
				],
			},
			({ result, log }) => {
				assert.deepStrictEqual(order(result), [
					["a", []],
					["b", ["a"]],
				]);
				assert.include(log, "peer dependency of a on b");
				assert.notInclude(log, "peer dependency of b on a");
			},
		),
	);

	it.live("is not blocked by an optional peer on a package that depends on it", () =>
		packed(
			{
				built: [
					pair("core", {
						peerDependencies: { adapter: "^1.0.0" },
						peerDependenciesMeta: { adapter: { optional: true } },
					}),
					pair("adapter", { dependencies: { core: "1.0.0" } }),
				],
			},
			({ result }) => {
				assert.deepStrictEqual(order(result), [
					["core", []],
					["adapter", ["core"]],
				]);
			},
		),
	);

	it.live("knows a sibling by the workspace: protocol in any section of the source manifest", () =>
		packed(
			{
				built: [
					{
						...CLI,
						source: {
							// A range in one section beside the protocol in another, both ways round.
							peerDependencies: { "@okfit/host": "^1.0.0" },
							devDependencies: { "@okfit/host": "workspace:*", "@okfit/kit": "workspace:*" },
							dependencies: { "@okfit/kit": "^1.0.0", "@okfit/optional": "^1.0.0" },
							optionalDependencies: { "@okfit/optional": "workspace:^" },
						},
						built: {
							peerDependencies: { "@okfit/host": "^1.0.0" },
							dependencies: { "@okfit/kit": "1.0.0", "@okfit/optional": "1.0.0" },
						},
					},
				],
				prepare: (workspace) =>
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						for (const name of ["@okfit/host", "@okfit/kit", "@okfit/optional"]) {
							const directory = `${workspace}/node_modules/${name}`;
							yield* fs.makeDirectory(directory, { recursive: true });
							yield* fs.writeFileString(`${directory}/package.json`, JSON.stringify({ name, version: "1.2.0" }));
						}
					}),
			},
			({ result }) => {
				assert.deepStrictEqual(
					indexed(result)[0]?.requires.map((each) => `${each.name}@${each.version}`),
					["@okfit/kit@1.2.0", "@okfit/optional@1.2.0", "@okfit/host@1.2.0"],
				);
			},
		),
	);

	it.live("leaves an optional peer outside the release out of requires", () =>
		packed(
			{
				built: [
					{
						...CLI,
						source: {
							devDependencies: {
								"@okfit/host": "workspace:*",
								"@okfit/extra": "workspace:*",
								"@okfit/kit": "workspace:*",
							},
						},
						built: {
							dependencies: { "@okfit/kit": "1.0.0" },
							peerDependencies: { "@okfit/host": "^1.0.0", "@okfit/extra": "^1.0.0", "@okfit/kit": "^1.0.0" },
							peerDependenciesMeta: { "@okfit/extra": { optional: true }, "@okfit/kit": { optional: true } },
						},
					},
				],
				prepare: (workspace) =>
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						for (const name of ["@okfit/host", "@okfit/extra", "@okfit/kit"]) {
							const directory = `${workspace}/node_modules/${name}`;
							yield* fs.makeDirectory(directory, { recursive: true });
							yield* fs.writeFileString(`${directory}/package.json`, JSON.stringify({ name, version: "1.2.0" }));
						}
					}),
			},
			({ result }) => {
				// A dependency that is also an optional peer is still needed.
				assert.deepStrictEqual(
					indexed(result)[0]?.requires.map((each) => each.name),
					["@okfit/kit", "@okfit/host"],
				);
			},
		),
	);

	it.live("says in the log what stopped a copy, and only the closed reason in the result", () =>
		packed(
			{
				built: [{ path: "a", name: "a", version: "1.0.0" }],
				prepare: (workspace) =>
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const file = `${workspace}/a/dist/prod/npm/meta/unreadable-7c1d`;
						yield* fs.writeFileString(file, "x");
						yield* fs.chmod(file, 0o000);
					}),
			},
			({ result, log }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:not-packed"]);
				assert.include(log, "Cannot pack a: ");
				assert.match(log, /Cannot pack a: PermissionDenied: .*meta/);
				assert.notInclude(JSON.stringify(result.outcomes), "unreadable");
			},
		),
	);

	it.live("in a dry run, lets a name a registry other than npm's does not have be published first", () =>
		packed(
			{
				dryRun: true,
				built: ["new", "there", "broken"].map((name) => ({
					path: name,
					name,
					version: "1.0.0",
					targets: [{ id: "company", registry: "https://npm.example.test/" }],
				})),
				registry: { new: 404, there: ["1.0.0"], broken: 500 },
			},
			({ result }) => {
				assert.deepStrictEqual(reasons(result), [
					"new:packed:",
					"there:failed:already-published",
					"broken:failed:registry-unreadable",
				]);
			},
		),
	);

	it.live("in a dry run, still reads the registries after one that does not have the name yet", () =>
		packed(
			{
				dryRun: true,
				built: [
					{
						path: "a",
						name: "a",
						version: "1.0.0",
						targets: [
							{ id: "company", registry: "https://npm.example.test/" },
							{ id: "npm", group: "company" },
						],
					},
				],
				registry: { a: 404 },
			},
			({ result }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:never-published"]);
			},
		),
	);

	it.live("asks no registry outside a dry run, for a package or for what it requires", () =>
		packed(
			{
				built: [needing("a", ["@okfit/engine"])],
				prepare: installed({ "@okfit/engine": "0.32.0" }),
				registry: { a: 500 },
				versions: { "@okfit/engine@0.32.0": 404 },
			},
			({ result, requests }) => {
				assert.deepStrictEqual(reasons(result), ["a:packed:"]);
				assert.deepStrictEqual(indexed(result)[0]?.requires, [{ name: "@okfit/engine", version: "0.32.0" }]);
				assert.deepStrictEqual(requests, []);
			},
		),
	);

	it.live("in a dry run, says dependency-missing for a required version a registry does not have", () =>
		packed(
			{
				dryRun: true,
				built: [needing("a", ["@okfit/engine"]), needing("b", ["@okfit/profiles"])],
				prepare: installed({ "@okfit/engine": "0.32.0", "@okfit/profiles": "0.18.0" }),
				versions: { "@okfit/engine@0.32.0": 404 },
			},
			({ result }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:dependency-missing", "b:packed:"]);
				assert.isUndefined(result.document);
			},
		),
	);

	it.live("in a dry run, says registry-unreadable for a requirement no registry answers for, after three tries", () =>
		packed(
			{
				dryRun: true,
				built: [needing("a", ["@okfit/engine"]), needing("b", ["@okfit/engine"])],
				prepare: installed({ "@okfit/engine": "0.32.0" }),
				versions: { "@okfit/engine@0.32.0": 500 },
			},
			({ result, requests }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:registry-unreadable", "b:failed:registry-unreadable"]);
				// One look-up, shared by both packages.
				assert.strictEqual(requests.filter((url) => url.endsWith("/0.32.0")).length, 3);
			},
		),
	);

	it.live("in a dry run, asks each registry of a package for what it requires, once a run", () =>
		packed(
			{
				dryRun: true,
				built: ["a", "b"].map((name) => ({
					...needing(name, ["@okfit/engine"]),
					targets: [{ id: "npm" }, { id: "company", group: "npm", registry: "https://npm.example.test/" }],
				})),
				prepare: installed({ "@okfit/engine": "0.32.0" }),
			},
			({ result, requests }) => {
				assert.deepStrictEqual(reasons(result), ["a:packed:", "b:packed:"]);
				assert.deepStrictEqual(requests.filter((url) => url.endsWith("/0.32.0")).sort(), [
					"https://npm.example.test/%40okfit%2Fengine/0.32.0",
					"https://registry.npmjs.org/%40okfit%2Fengine/0.32.0",
				]);
			},
		),
	);

	it.live("in a dry run, keeps the reason a package already failed for", () =>
		packed(
			{
				dryRun: true,
				built: [needing("a", ["@okfit/engine"])],
				prepare: installed({ "@okfit/engine": "0.32.0" }),
				registry: { a: ["1.0.0"] },
				versions: { "@okfit/engine@0.32.0": 404 },
			},
			({ result }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:already-published"]);
			},
		),
	);

	it.live("in a dry run, reads each registry and says what it answered", () =>
		packed(
			{
				dryRun: true,
				built: ["fresh", "there", "unknown", "broken"].map((name) => ({ path: name, name, version: "1.0.0" })),
				registry: { there: ["0.9.0", "1.0.0"], unknown: 404, broken: 500 },
			},
			({ result, requests }) => {
				assert.deepStrictEqual(reasons(result), [
					"fresh:packed:",
					"there:failed:already-published",
					"unknown:failed:never-published",
					"broken:failed:registry-unreadable",
				]);
				assert.isUndefined(result.document);
				// Three tries of the one that cannot be read, one of each that answered.
				assert.strictEqual(requests.filter((url) => url.endsWith("/broken")).length, 3);
				assert.strictEqual(requests.filter((url) => url.endsWith("/unknown")).length, 1);
			},
		),
	);

	it.live("in a dry run, says too-large for every package when their files pass 40,000,000 bytes", () =>
		Effect.gen(function* () {
			const built = (size: number): ReadonlyArray<BuiltPackage> => [
				{ path: "a", name: "a", version: "1.0.0", meta: false, files: { "PACK-SIZE": String(size) } },
				{ path: "b", name: "b", version: "1.0.0", meta: false, files: { "PACK-SIZE": "20000000" } },
			];
			yield* packed({ dryRun: true, built: built(20_000_000) }, ({ result }) => {
				assert.deepStrictEqual(reasons(result), ["a:failed:too-large", "b:failed:too-large"]);
			});
			yield* packed({ dryRun: true, built: built(19_000_000) }, ({ result }) => {
				assert.deepStrictEqual(reasons(result), ["a:packed:", "b:packed:"]);
			});
			// Outside a dry run the size is not judged.
			yield* packed({ built: built(20_000_000) }, ({ result }) => {
				assert.deepStrictEqual(reasons(result), ["a:packed:", "b:packed:"]);
			});
		}),
	);
});
