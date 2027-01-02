import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, layer } from "@effect/vitest";
import { readContract } from "@savvy-web/silk-engine/cloudflare";
import { Effect, Option } from "effect";
import { Command } from "effect/cli";
import { afterAll, vi } from "vitest";
import type { CloudflareCheckOptions } from "../../src/commands/cloudflare/check.js";
import { refusalsOfOutput, runCloudflareCheck } from "../../src/commands/cloudflare/check.js";
import { cloudflareCommand } from "../../src/commands/cloudflare/index.js";
import { Capture } from "../utils/capture.js";
import { repository } from "./fixture.js";

// Real directories: the reader of a build output answers to links and file kinds, and the command finds the contract
// file from the working directory.
const temporary = mkdtempSync(join(tmpdir(), "cloudflare-check-"));
afterAll(() => {
	vi.restoreAllMocks();
	rmSync(temporary, { recursive: true, force: true });
});

const built = () => repository(temporary);
type Built = ReturnType<typeof built>;

const options = (it: Built, extra: Partial<CloudflareCheckOptions> = {}): CloudflareCheckOptions => ({
	prefix: "shop",
	app: "orders",
	siblings: "orders,invoices",
	environment: "staging",
	bindings: it.bindings,
	hostnames: it.hostnames,
	root: it.root,
	pullRequest: Option.none(),
	contract: Option.some(it.contract),
	...extra,
});

/** Everything but the output that `orders`' staging build is checked against. */
const against = (contract: string, { env, domains }: Built["config"]) =>
	readContract(contract).pipe(
		Effect.map((read) => ({
			contract: read,
			app: "orders",
			siblings: ["orders"],
			target: { environment: "staging" } as const,
			bindings: { orders: { d1: { DB: { id: env.DB.id, name: env.DB.name } } } },
			hostnames: { orders: domains[0] },
		})),
	);

const check = (values: CloudflareCheckOptions) => Capture.run(runCloudflareCheck(values));

const root = Command.make("savvy").pipe(Command.withSubcommands([cloudflareCommand]));

/** The command as `main()` runs it: parsed from words, with the real failure report and exit code. */
const parsed = (words: ReadonlyArray<string>) =>
	Capture.main(
		Command.runWith(root, { version: "0.0.0" })(["cloudflare", "check", ...words]).pipe(
			Effect.provide(NodeServices.layer),
		),
	);

const flags = (it: Built): Record<string, string> => ({
	"--prefix": "shop",
	"--app": "orders",
	"--siblings": "orders,invoices",
	"--environment": "staging",
	"--bindings": it.bindings,
	"--hostnames": it.hostnames,
	"--root": it.root,
	"--contract": it.contract,
});
const words = (values: Record<string, string>) => Object.entries(values).flat();

layer(NodeServices.layer)("savvy cloudflare check", (it) => {
	it.effect("passes an output that matches, exit 0", () =>
		Effect.gen(function* () {
			const result = yield* check(options(built()));
			assert.deepStrictEqual(result.stdout, ["orders: the build output passes for staging"]);
			assert.strictEqual(result.exitCode, 0);
		}),
	);

	it.effect("passes the same from words, and finds the contract file at or above the working directory", () =>
		Effect.gen(function* () {
			const repo = built();
			const { "--contract": _, ...without } = flags(repo);
			vi.spyOn(process, "cwd").mockReturnValue(repo.root.replace(/deploy$/, "deploy/.cloudflare"));
			const result = yield* parsed(words(without));
			vi.restoreAllMocks();
			assert.deepStrictEqual(result.stdout, ["orders: the build output passes for staging"]);
			assert.strictEqual(result.exitCode, 0);
		}),
	);

	it.effect("prints every refusal of the reader and of the check, exit 1", () =>
		Effect.gen(function* () {
			const repo = built();
			writeFileSync(join(repo.worker, "bundle", "stowaway.js"), "");
			writeFileSync(repo.workerConfig, JSON.stringify({ ...repo.config, name: "shop-console-staging" }));
			const result = yield* check(options(repo));
			assert.strictEqual(result.exitCode, 1);
			const lines = result.stdout.join("\n").split("\n");
			assert.strictEqual(lines[0], "orders's build output is refused:");
			assert.isTrue(lines.slice(1).every((line) => line.startsWith("  - ")));
			assert.include(lines.join("\n"), "stowaway.js");
			assert.include(lines.join("\n"), "must be shop-orders-staging");
		}),
	);

	// A pass is exit 0 and no refusal, so an output the check never saw must be one, whatever its reader recorded.
	it.effect("refuses an output that was not read, and says so when its reader gave no reason", () =>
		Effect.gen(function* () {
			const { config, contract } = built();
			const root = { buildContext: { isPreview: false, mode: "staging" } };
			const granted = yield* against(contract, config);
			const refusals = (root: unknown, worker: unknown, reasons: ReadonlyArray<string> = []) => {
				const found: Array<string> = [];
				refusalsOfOutput({ root, worker, assets: false, refusals: reasons }, granted, found);
				return found;
			};
			assert.deepStrictEqual(refusals(root, config), []);
			const unread = ["the build output could not be read"];
			assert.deepStrictEqual(refusals(undefined, config), unread);
			assert.deepStrictEqual(refusals(root, undefined), unread);
			assert.deepStrictEqual(refusals(undefined, undefined), unread);
			assert.deepStrictEqual(refusals(undefined, config, ["a reason"]), ["a reason"]);
		}),
	);

	// A build chooses how many there are, and a call takes only so many arguments.
	it.effect("keeps every one of very many refusals, of the reader and of the check", () =>
		Effect.gen(function* () {
			const many = 250_000;
			const { config, contract } = built();
			const modules = Object.fromEntries(Array.from({ length: many }, (_, index) => [`${index}.js`, 0]));
			const output = {
				root: { buildContext: { isPreview: false, mode: "staging" } },
				worker: { ...config, manifest: { ...config.manifest, modules: { ...config.manifest.modules, ...modules } } },
				assets: false,
				refusals: Array.from({ length: many }, (_, index) => `reason ${index}`),
			};
			const found: Array<string> = [];
			refusalsOfOutput(output, yield* against(contract, config), found);
			assert.strictEqual(found.length, 2 * many);
			assert.strictEqual(found[many - 1], `reason ${many - 1}`);
			assert.include(found[many], "must be a kind of module this contract has");
		}),
	);

	it.effect("refuses a --prefix the contract file does not have, naming both", () =>
		Effect.gen(function* () {
			const result = yield* check(options(built(), { prefix: "store" }));
			assert.strictEqual(result.exitCode, 1);
			assert.include(result.stdout.join("\n"), "  - --prefix is store, and the contract file's prefix is shop");
		}),
	);

	it.effect("keeps a file name that holds a line break and a command on one line", () =>
		Effect.gen(function* () {
			const repo = built();
			writeFileSync(join(repo.worker, "bundle", "##[add-mask]x\n::error::x"), "");
			writeFileSync(join(repo.root, "y\n::error::y"), "");
			const result = yield* check(options(repo));
			assert.strictEqual(result.exitCode, 1);
			const text = result.stdout.join("\n");
			assert.notInclude(text, "::");
			assert.notInclude(text, "##[");
			assert.isTrue(
				text
					.split("\n")
					.slice(1)
					.every((line) => line.startsWith("  - ")),
			);
			assert.include(text, "\\u000a");
		}),
	);

	// A field's name may be printed, so that it can be corrected; a value of a file may not.
	it.effect("refuses bindings, hostnames and a contract file that cannot be used, printing no value of them", () =>
		Effect.gen(function* () {
			const cases: ReadonlyArray<readonly [(repo: Built) => void, string]> = [
				[(repo) => writeFileSync(repo.bindings, "SECRET_VALUE not json"), "the bindings file is not readable JSON"],
				[(repo) => writeFileSync(repo.bindings, "\uFEFF{}"), "the bindings file is not readable JSON"],
				[(repo) => rmSync(repo.bindings), "the bindings file is not readable JSON"],
				[(repo) => writeFileSync(repo.hostnames, "SECRET_VALUE"), "the hostnames file is not readable JSON"],
				[(repo) => writeFileSync(repo.contract, "SECRET_VALUE {"), "is not valid JSONC"],
				[
					(repo) => writeFileSync(repo.contract, '{ "prefix": "SECRET_VALUE" }'),
					"the contract file: prefix: must be lower-case letters",
				],
				[
					(repo) => writeFileSync(repo.contract, '{ "prefix": "shop", "SECRET_FIELD": "SECRET_VALUE" }'),
					"the contract file: SECRET_FIELD: is not a field of the contract",
				],
				[(repo) => rmSync(repo.contract), "is not a readable file"],
			];
			for (const [spoil, expected] of cases) {
				const repo = built();
				spoil(repo);
				const result = yield* check(options(repo));
				const text = result.stdout.join("\n");
				assert.strictEqual(result.exitCode, 1, expected);
				assert.include(text, expected);
				assert.notInclude(text, "passes", expected);
				const printed = [...result.stdout, ...result.stderr].join("\n");
				assert.notInclude(printed, "SECRET_VALUE", expected);
				assert.notInclude(printed, "not json", expected);
			}
		}),
	);

	it.effect("refuses when no contract file is at or above the working directory", () =>
		Effect.gen(function* () {
			const repo = built();
			rmSync(repo.contract);
			vi.spyOn(process, "cwd").mockReturnValue(repo.directory);
			const result = yield* check(options(repo, { contract: Option.none() }));
			vi.restoreAllMocks();
			assert.strictEqual(result.exitCode, 1);
			assert.include(result.stdout.join("\n"), "  - no cloudflare.contract.jsonc at or above ");
		}),
	);

	it.effect("exits 64, printing nothing on stdout, when it is called wrongly", () =>
		Effect.gen(function* () {
			const repo = built();
			const full = flags(repo);
			const without = (flag: string) => words(Object.fromEntries(Object.entries(full).filter(([k]) => k !== flag)));
			const replaced = (flag: string, value: string) => words({ ...full, [flag]: value });
			// Each with what the error says. The help is on stderr too and names every flag, so it is not asked.
			const bad: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
				[[], "Missing required flag: --prefix"],
				[without("--prefix"), "Missing required flag: --prefix"],
				[without("--app"), "Missing required flag: --app"],
				[without("--siblings"), "Missing required flag: --siblings"],
				[without("--environment"), "Missing required flag: --environment"],
				[without("--bindings"), "Missing required flag: --bindings"],
				[without("--hostnames"), "Missing required flag: --hostnames"],
				[without("--root"), "Missing required flag: --root"],
				[replaced("--prefix", "Shop"), 'Invalid value for flag --prefix: "Shop"'],
				[replaced("--app", "../orders"), 'Invalid value for flag --app: "../orders". Expected: '],
				[replaced("--app", 'a"\n::x'), 'Invalid value for flag --app: "a\\u0022\\u000a\\u003a\\u003ax". Expected: '],
				[
					replaced("--siblings", "orders,Invoices!"),
					'Invalid value for flag --siblings: "Invoices\\u0021". Expected: ',
				],
				[replaced("--siblings", "orders,"), "Missing value for flag --siblings."],
				[replaced("--bindings", ""), "Missing value for flag --bindings."],
				[replaced("--hostnames", ""), "Missing value for flag --hostnames."],
				[replaced("--root", ""), "Missing value for flag --root. Expected: a path"],
				[replaced("--contract", ""), "Missing value for flag --contract."],
				[replaced("--environment", "local"), 'Invalid value for flag --environment: "local"'],
				[replaced("--environment", "preview"), "Missing required flag: --pull-request"],
				[
					[...replaced("--environment", "preview"), "--pull-request", "0"],
					'Invalid value for flag --pull-request: "0"',
				],
				[
					[...replaced("--environment", "preview"), "--pull-request", "1e3"],
					'Invalid value for flag --pull-request: "1e3"',
				],
				[
					[...replaced("--environment", "preview"), "--pull-request", "012"],
					'Invalid value for flag --pull-request: "012"',
				],
				[
					[...replaced("--environment", "preview"), "--pull-request", "10000000"],
					'Invalid value for flag --pull-request: "10000000"',
				],
				[[...words(full), "--pull-request", "12"], "--pull-request is for --environment preview only"],
				[[...words(full), "--prefix", "store"], 'Invalid value for flag --prefix: "2 occurrences"'],
				[[...words(full), "--nope", "x"], "Unrecognized flag: --nope"],
				[[...words(full), "extra"], 'Unexpected positional argument: "extra"'],
				[[...words(full), "--root"], "Missing value for flag --root. Expected: string"],
			];
			for (const [each, message] of bad) {
				const result = yield* parsed(each);
				assert.strictEqual(result.exitCode, 64, each.join(" "));
				assert.deepStrictEqual(result.stdout, [], each.join(" "));
				const error = result.stderr.find((entry) => entry.includes("ERROR\n")) ?? "";
				assert.include(error, message, each.join(" "));
			}
		}),
	);

	it.effect("takes a pull request's number with --environment preview", () =>
		Effect.gen(function* () {
			const result = yield* parsed([
				...words({ ...flags(built()), "--environment": "preview" }),
				"--pull-request",
				"12",
			]);
			// The output is staging's, so a preview of it is refused, not called wrongly.
			assert.strictEqual(result.exitCode, 1);
			assert.include(result.stdout.join("\n"), "shop-orders-pr-12");
		}),
	);
});
