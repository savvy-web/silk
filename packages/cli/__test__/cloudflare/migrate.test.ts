import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, layer } from "@effect/vitest";
import { ScriptedSpawner } from "@effected/commands";
import { Effect } from "effect";
import { afterAll, vi } from "vitest";
import { runCloudflareMigrate } from "../../src/commands/cloudflare/migrate.js";
import { Capture } from "../utils/capture.js";

const temporary = mkdtempSync(join(tmpdir(), "cloudflare-migrate-"));
afterAll(() => {
	vi.restoreAllMocks();
	rmSync(temporary, { recursive: true, force: true });
});

function app(...bindings: ReadonlyArray<string>) {
	const root = mkdtempSync(join(temporary, "repo-"));
	writeFileSync(join(root, "cloudflare.contract.jsonc"), JSON.stringify({ prefix: "shop" }));
	const directory = join(root, "apps", "orders");
	mkdirSync(directory, { recursive: true });
	for (const name of bindings) mkdirSync(join(directory, "migrations", name), { recursive: true });
	return directory;
}

const TIP = "run this from the app's directory";

/** The command from the app's directory, through `main()`'s failure report, over a scripted spawner. */
const migrate = (directory: string, exit = 0, name = "orders") => {
	const spawner = ScriptedSpawner.make(() => ({ exit }));
	vi.spyOn(process, "cwd").mockReturnValue(directory);
	return Capture.main(runCloudflareMigrate(name).pipe(Effect.provide(spawner.layer))).pipe(
		Effect.tap(() => Effect.sync(() => vi.restoreAllMocks())),
		Effect.map((result) => ({ ...result, spawns: spawner.spawns })),
	);
};

layer(NodeServices.layer)("savvy cloudflare migrate", (it) => {
	it.effect("applies the migrations of the app in the working directory, in name order", () =>
		Effect.gen(function* () {
			const directory = app("STOCK", "DB");
			const result = yield* migrate(directory);
			assert.strictEqual(result.exitCode, 0);
			assert.deepStrictEqual(result.stdout, [
				"orders: applying DB's migrations to shop-orders-db-local",
				"orders: applying STOCK's migrations to shop-orders-stock-local",
			]);
			assert.deepStrictEqual(
				result.spawns.map((spawn) => spawn.cwd),
				[directory, directory],
			);
		}),
	);

	it.effect("stops at the first that fails, exit 1, with no tip about the directory when cf itself failed", () =>
		Effect.gen(function* () {
			const result = yield* migrate(app("DB", "STOCK"), 7);
			assert.strictEqual(result.exitCode, 1);
			assert.strictEqual(result.spawns.length, 1);
			const text = result.stderr.join("\n");
			assert.include(text, "DB's migrations failed: cf exited 7");
			assert.notInclude(text, TIP);
		}),
	);

	it.effect("says to run it from the app's directory when there is no contract file", () =>
		Effect.gen(function* () {
			const result = yield* migrate(mkdtempSync(join(temporary, "bare-")));
			const text = result.stderr.join("\n");
			assert.strictEqual(result.exitCode, 1);
			assert.strictEqual(result.spawns.length, 0);
			assert.include(text, "no cloudflare.contract.jsonc at or above ");
			assert.include(text, TIP);
		}),
	);

	it.effect("runs nothing without a migrations directory, exit 0", () =>
		Effect.gen(function* () {
			const result = yield* migrate(app());
			assert.strictEqual(result.exitCode, 0);
			assert.deepStrictEqual(result.stdout, ["orders: no migrations to apply"]);
			assert.strictEqual(result.spawns.length, 0);
		}),
	);

	it.effect("fails for a name no app may have, quoting it, exit 1", () =>
		Effect.gen(function* () {
			const result = yield* migrate(app("DB"), 0, "x\n::error::y");
			assert.strictEqual(result.exitCode, 1);
			assert.strictEqual(result.spawns.length, 0);
			const text = result.stderr.join("\n");
			assert.include(text, "an app's directory must be lower-case letters, digits and dashes");
			assert.notInclude(text, "::");
		}),
	);
});
