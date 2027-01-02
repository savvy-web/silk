import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, layer } from "@effect/vitest";
import { ScriptedSpawner } from "@effected/commands";
import { Effect } from "effect";
import { afterAll } from "vitest";
import { localDatabaseId } from "../../src/cloudflare/contract.js";
import { CONTRACT_FILE } from "../../src/cloudflare/contract-path.js";
import { applyLocalMigrations } from "../../src/cloudflare/index.js";

// Real directories: the id comes from `contract()`, which reads the contract file from disk. Nothing is spawned.
const temporary = mkdtempSync(join(tmpdir(), "migrations-"));
afterAll(() => rmSync(temporary, { recursive: true, force: true }));

/** A repository with the app `orders`, holding a directory for each name under its migrations/. */
function app(...directories: ReadonlyArray<string>) {
	const root = mkdtempSync(join(temporary, "repo-"));
	writeFileSync(join(root, CONTRACT_FILE), JSON.stringify({ prefix: "shop" }));
	const directory = join(root, "apps", "orders");
	mkdirSync(directory, { recursive: true });
	for (const name of directories) mkdirSync(join(directory, "migrations", name), { recursive: true });
	return directory;
}

const args = (binding: string, name: string) => [
	"exec",
	"cf",
	"d1",
	"migrations",
	"apply",
	localDatabaseId(name),
	"--local",
	"--dir",
	`migrations/${binding}`,
	"--quiet",
];

/** Run over a spawner scripted to exit with `exit` for a call's arguments, recording every call. */
const run = (directory: string, exit: (words: ReadonlyArray<string>) => number = () => 0, name = "orders") => {
	const spawner = ScriptedSpawner.make((_command, words) => ({ exit: exit(words) }));
	const started: Array<string> = [];
	return applyLocalMigrations({
		app: name,
		directory,
		onApply: (binding, database) => Effect.sync(() => void started.push(`${binding} ${database}`)),
	}).pipe(
		Effect.result,
		Effect.provide(spawner.layer),
		Effect.map((result) => ({ result, started, spawns: spawner.spawns })),
	);
};

layer(NodeServices.layer)("applyLocalMigrations", (it) => {
	it.effect("applies each binding's directory in name order, to the id contract() gives it", () =>
		Effect.gen(function* () {
			const directory = app("STOCK", "DB");
			const { result, started, spawns } = yield* run(directory);
			assert.deepStrictEqual(result._tag === "Success" ? result.success : result.failure, ["DB", "STOCK"]);
			assert.deepStrictEqual(
				spawns.map((spawn) => [spawn.command, spawn.args, spawn.cwd]),
				[
					["pnpm", args("DB", "shop-orders-db-local"), directory],
					["pnpm", args("STOCK", "shop-orders-stock-local"), directory],
				],
			);
			// The person's terminal is cf's, and cf stays in the terminal's process group so it can read it.
			for (const { options } of spawns) {
				assert.deepStrictEqual(
					[options.stdin, options.stdout, options.stderr, options.detached],
					["inherit", "inherit", "inherit", false],
				);
			}
			assert.deepStrictEqual(started, ["DB shop-orders-db-local", "STOCK shop-orders-stock-local"]);
		}),
	);

	it.effect("passes over what is not a binding's name", () =>
		Effect.gen(function* () {
			const directory = app("DB", "notes", ".cache");
			const { spawns } = yield* run(directory);
			assert.strictEqual(spawns.length, 1);
		}),
	);

	it.effect("stops at the first that fails", () =>
		Effect.gen(function* () {
			const { result, spawns } = yield* run(app("DB", "STOCK"), () => 3);
			assert.strictEqual(spawns.length, 1);
			assert.strictEqual(result._tag, "Failure");
			if (result._tag === "Failure") {
				assert.strictEqual(result.failure._tag, "MigrationError");
				assert.include(result.failure.message, "DB");
				assert.include(result.failure.message, "cf exited 3");
				assert.isFalse(result.failure.aboutDirectory);
			}
		}),
	);

	it.effect("fails when the command cannot be started", () =>
		Effect.gen(function* () {
			const spawner = ScriptedSpawner.make((command) => ScriptedSpawner.notFound(command));
			const error = yield* applyLocalMigrations({ app: "orders", directory: app("DB") }).pipe(
				Effect.provide(spawner.layer),
				Effect.flip,
			);
			assert.strictEqual(error._tag, "MigrationError");
			assert.include(error.message, "pnpm");
			assert.isFalse(error.aboutDirectory);
		}),
	);

	it.effect("runs nothing for an app without migrations", () =>
		Effect.gen(function* () {
			const { result, spawns } = yield* run(app());
			assert.deepStrictEqual(result._tag === "Success" ? result.success : result.failure, []);
			assert.strictEqual(spawns.length, 0);
		}),
	);

	it.effect("fails when migrations is a file", () =>
		Effect.gen(function* () {
			const directory = app();
			writeFileSync(join(directory, "migrations"), "");
			const { result, spawns } = yield* run(directory);
			assert.strictEqual(result._tag, "Failure");
			if (result._tag === "Failure") {
				assert.include(result.failure.message, "migrations");
				assert.isTrue(result.failure.aboutDirectory);
			}
			assert.strictEqual(spawns.length, 0);
		}),
	);

	it.effect("fails for a name no app may have, and with no contract file", () =>
		Effect.gen(function* () {
			for (const [directory, name, message] of [
				[app("DB"), "Orders!", "an app's directory must be lower-case letters, digits and dashes"],
				[mkdtempSync(join(temporary, "bare-")), "orders", `no ${CONTRACT_FILE} at or above `],
			] as const) {
				const { result, spawns } = yield* run(directory, () => 0, name);
				assert.strictEqual(result._tag, "Failure", name);
				if (result._tag === "Failure") {
					assert.include(result.failure.message, message);
					assert.isTrue(result.failure.aboutDirectory);
				}
				assert.strictEqual(spawns.length, 0);
			}
		}),
	);
});
