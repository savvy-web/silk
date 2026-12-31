import { assert, describe, it } from "@effect/vitest";
import { WorkspaceCatalogs } from "@effected/workspaces";
import { MAX_UPDATE_PEERS, UpdatePeer, UpdateReport } from "@savvy-web/sdk/plan";
import { Effect, Fiber, Logger, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import type { UnmetPeer } from "../../../src/update/peers.js";
import { PEER_READING_SECONDS, comparePeers, readPeers } from "../../../src/update/peers.js";
import {
	ALIASED_ROOT,
	CATALOG_MEMBER,
	DOM_MISSING,
	DOM_UNMET,
	DOM_UNMET_MOVED,
	LINKED_ROOT,
	MET,
	ONE_INSTANCE,
	OPTIONAL_UNMET,
	OTHER_KINDS,
	SECOND_DECLARER,
	SPLIT_ROOT,
	TWO_INSTANCES,
} from "../../utils/peer-fixtures.js";
import type { Hooks } from "../../utils/update.js";
import { repository } from "../../utils/update.js";

/** A one-package repository with a workspace file, holding `lockfile`. */
const single = (lockfile: string, yaml = "") => ({
	"/repo/package.json": '{ "name": "r" }\n',
	"/repo/pnpm-workspace.yaml": `packages:\n  - .\n${yaml}`,
	"/repo/pnpm-lock.yaml": lockfile,
});

/** The same repository with no workspace file. */
const plain = (lockfile: string) => ({
	"/repo/package.json": '{ "name": "r" }\n',
	"/repo/pnpm-lock.yaml": lockfile,
});

const members = (lockfile: string) => ({
	"/repo/package.json": '{ "name": "r" }\n',
	"/repo/pnpm-workspace.yaml": "packages:\n  - packages/*\ncatalog:\n  react: ^18.0.0\n",
	"/repo/packages/a/package.json": '{ "name": "a", "version": "1.0.0", "peerDependencies": { "react": "catalog:" } }\n',
	"/repo/packages/b/package.json": '{ "name": "b", "version": "1.0.0" }\n',
	"/repo/pnpm-lock.yaml": lockfile,
});

const read = (files: Readonly<Record<string, string>>, hooks?: Hooks) =>
	readPeers("/repo", "after").pipe(Effect.provide(repository(files, hooks)));

const between = (before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		return comparePeers(yield* read(before), yield* read(after));
	});

/** `effect`, and the lines it logged. */
const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const lines: Array<string> = [];
		const logger = Logger.make(({ message }) => {
			lines.push(Array.isArray(message) ? message.join(" ") : String(message));
		});
		const value = yield* effect.pipe(Effect.provide(Logger.layer([logger])));
		return { value, lines };
	});

const REACT_FOR_DOM = { importer: ".", dependency: "react", wanted: "^18.2.0", found: "17.0.2" };

describe("the peers an update adds", () => {
	it.effect("adds nothing when every peer stays met", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(MET), single(MET)), { checked: true, added: [], omitted: 0 });
		}),
	);

	it.effect("names a required peer the update left unmet", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(MET), single(DOM_UNMET)), {
				checked: true,
				added: [REACT_FOR_DOM],
				omitted: 0,
			});
		}),
	);

	it.effect("does not count a peer that was unmet already, though the parent and the wanted range moved", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(DOM_UNMET), single(DOM_UNMET_MOVED)), {
				checked: true,
				added: [],
				omitted: 0,
			});
		}),
	);

	it.effect("counts the same dependency unmet for another declaring package", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(DOM_UNMET_MOVED), single(SECOND_DECLARER)), {
				checked: true,
				added: [{ importer: ".", dependency: "react", wanted: "^18.2.0", found: "17.0.2" }],
				omitted: 0,
			});
		}),
	);

	it.effect("counts a peer with a wrong version that now has none", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(DOM_UNMET), single(DOM_MISSING)), {
				checked: true,
				added: [{ importer: ".", dependency: "react", wanted: "^18.2.0" }],
				omitted: 0,
			});
		}),
	);

	it.effect("does not count a peer that had none before either", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(DOM_MISSING), single(DOM_MISSING)), {
				checked: true,
				added: [],
				omitted: 0,
			});
		}),
	);

	it.effect("counts a second instance of the asking package, and names only its row", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(ONE_INSTANCE), single(TWO_INSTANCES)), {
				checked: true,
				added: [{ importer: ".", dependency: "react", wanted: "^16.8.0 || ^17.0.0 || ^18.0.0", found: "16.0.0" }],
				omitted: 0,
			});
		}),
	);

	it.effect("counts nothing when an instance of the asking package goes", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(TWO_INSTANCES), single(ONE_INSTANCE)), {
				checked: true,
				added: [],
				omitted: 0,
			});
		}),
	);

	it.effect("reads file:, tarball, git and uninstallable optional dependencies of the root", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(OTHER_KINDS), single(OTHER_KINDS)), {
				checked: true,
				added: [],
				omitted: 0,
			});
		}),
	);

	it.effect("reads a root that links a workspace member", () =>
		Effect.gen(function* () {
			const linked = {
				...members(LINKED_ROOT),
				"/repo/package.json": '{ "name": "r", "devDependencies": { "a": "workspace:*" } }\n',
				"/repo/packages/a/package.json":
					'{ "name": "a", "version": "1.0.0", "peerDependencies": { "react": "^18.0.0" } }\n',
			};
			assert.isTrue((yield* between(linked, linked)).checked);
		}),
	);

	it.effect("says one row once when two packages ask for the same", () =>
		Effect.gen(function* () {
			// Two rows of the report, `react-dom` and `react-test-renderer`, one with each range.
			const found = yield* between(single(MET), single(SECOND_DECLARER.replaceAll("^18.3.1", "^18.2.0")));
			assert.deepStrictEqual(found, { checked: true, added: [REACT_FOR_DOM], omitted: 0 });
		}),
	);

	it.effect("leaves out an optional peer", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(MET), single(OPTIONAL_UNMET)), {
				checked: true,
				added: [],
				omitted: 0,
			});
		}),
	);

	it.effect("applies the workspace's peer dependency rules", () =>
		Effect.gen(function* () {
			const rules = 'peerDependencyRules:\n  allowedVersions:\n    react: "17"\n';
			assert.deepStrictEqual(yield* between(single(MET), single(DOM_UNMET, rules)), {
				checked: true,
				added: [],
				omitted: 0,
			});
		}),
	);

	it.effect("reads the catalog peer range of a linked workspace member", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(single(MET), members(CATALOG_MEMBER)), {
				checked: true,
				added: [{ importer: "packages/b", dependency: "react", wanted: "^18.0.0", found: "17.0.2" }],
				omitted: 0,
			});
		}),
	);

	it.effect("leaves found out when nothing is installed", () =>
		Effect.gen(function* () {
			const missing = DOM_UNMET.replace("      react: 17.0.2\n      scheduler", "      scheduler");
			const found = yield* between(single(MET), single(missing));
			assert.deepStrictEqual(found, {
				checked: true,
				added: [{ importer: ".", dependency: "react", wanted: "^18.2.0" }],
				omitted: 0,
			});
		}),
	);

	it.effect("checks a repository with no workspace file", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* between(plain(MET), plain(DOM_UNMET)), {
				checked: true,
				added: [REACT_FOR_DOM],
				omitted: 0,
			});
		}),
	);
});

describe("a reading that cannot be proven complete", () => {
	const unchecked = { checked: false, added: [], omitted: 0 };

	const cases: ReadonlyArray<
		readonly [name: string, files: Readonly<Record<string, string>>, hooks: Hooks, why: RegExp]
	> = [
		[
			"a lockfile that is missing",
			{ "/repo/package.json": '{ "name": "r" }\n', "/repo/pnpm-workspace.yaml": "packages:\n  - .\n" },
			{},
			/pnpm-lock\.yaml/,
		],
		["a lockfile that cannot be read", single("lockfileVersion: ["), {}, /pars/i],
		["rules that cannot be looked up", single(DOM_UNMET), "broken", /catalog/i],
		[
			"a workspace member that cannot be read",
			{ ...members(CATALOG_MEMBER), "/repo/packages/a/package.json": "{" },
			{},
			/discovery/i,
		],
		["a linked package that is no member", single(CATALOG_MEMBER), {}, /unresolvedEdge/],
		["an aliased dependency of the root", single(ALIASED_ROOT), {}, /root dependency dom resolves to no package/],
		["an aliased dependency of a repository with no workspace file", plain(ALIASED_ROOT), {}, /dom/],
		[
			"a member with a lockfile of its own",
			{
				"/repo/package.json": '{ "name": "r" }\n',
				"/repo/pnpm-workspace.yaml": "packages:\n  - packages/*\nsharedWorkspaceLockfile: false\n",
				"/repo/packages/a/package.json": '{ "name": "a" }\n',
				"/repo/pnpm-lock.yaml": SPLIT_ROOT,
			},
			{},
			/not in the lockfile: packages\/a/,
		],
		[
			"a lockfile that lacks the root importer",
			plain(SPLIT_ROOT.replace(".: {}", "packages/a: {}")),
			{},
			/not in the lockfile: \./,
		],
	];

	for (const [name, files, hooks, why] of cases) {
		it.effect(`is what ${name} gives, with one line saying why`, () =>
			Effect.gen(function* () {
				const { value, lines } = yield* logged(read(files, hooks));
				assert.isTrue(Option.isNone(value));
				assert.strictEqual(lines.length, 1);
				assert.match(lines[0] as string, /^The peers after the update could not be checked: [^\n]+$/);
				assert.match(lines[0] as string, why);
			}),
		);
	}

	it.effect("is what a lookup that dies gives, and it stays no failure", () =>
		Effect.gen(function* () {
			// The unstubbed double of the kit dies on any call.
			const value = yield* readPeers("/repo", "before").pipe(
				Effect.provide(WorkspaceCatalogs.layerTest(), { local: true }),
				Effect.provide(repository(single(MET))),
			);
			assert.isTrue(Option.isNone(value));
		}),
	);

	it.effect("is what workspace services of another directory give", () =>
		Effect.gen(function* () {
			const other = Object.fromEntries(
				Object.entries(single(MET)).map(([file, text]) => [file.replace("/repo/", "/other/"), text]),
			);
			const { value, lines } = yield* logged(
				readPeers("/other", "before").pipe(Effect.provide(repository({ ...single(MET), ...other }))),
			);
			assert.isTrue(Option.isNone(value));
			assert.match(lines[0] as string, /bound to \/repo, not \/other/);
		}),
	);

	it.effect("makes the comparison unchecked from either side", () =>
		Effect.gen(function* () {
			const broken = single("lockfileVersion: [");
			assert.deepStrictEqual(yield* between(broken, single(DOM_UNMET)), unchecked);
			assert.deepStrictEqual(yield* between(single(MET), broken), unchecked);
		}),
	);
});

/** A required unmet peer as a reading holds it. */
const unmet = (partial: Partial<UnmetPeer> = {}): UnmetPeer => ({
	importer: ".",
	dependency: "react",
	wanted: "^18.0.0",
	found: "17.0.2",
	declaredBy: "react-dom",
	...partial,
});

const added = (...rows: ReadonlyArray<UnmetPeer>) => comparePeers(Option.some([]), Option.some(rows));

/** The report a comparison goes into, built and written as the action does. */
const written = (peers: ReturnType<typeof comparePeers>) =>
	Schema.encodeSync(UpdateReport)(
		new UpdateReport({
			moves: [],
			held: [],
			steps: [],
			peers: { checked: peers.checked, added: peers.added },
			...(peers.omitted === 0 ? {} : { omitted: { moves: 0, held: 0, peers: peers.omitted } }),
		}),
	);

describe("the bounds of the report", () => {
	it("cuts a long range and a long version to 64 characters ending in ...", () => {
		const long = "a".repeat(70);
		const [row] = added(unmet({ wanted: long, found: long })).added;
		assert.instanceOf(row, UpdatePeer);
		assert.strictEqual(row?.wanted, `${"a".repeat(61)}...`);
		assert.strictEqual(row?.found, `${"a".repeat(61)}...`);
		assert.strictEqual(added(unmet({ wanted: "b".repeat(64) })).added[0]?.wanted, "b".repeat(64));
	});

	it("holds the first of them by importer and counts the rest", () => {
		const rows = Array.from({ length: MAX_UPDATE_PEERS + 3 }, (_, index) =>
			unmet({ importer: `packages/${index + 10}` }),
		);
		const found = added(...[...rows].reverse());
		assert.strictEqual(found.added.length, MAX_UPDATE_PEERS);
		assert.strictEqual(found.added[0]?.importer, "packages/10");
		assert.strictEqual(found.omitted, 3);
	});

	it("keeps rows that differ only past the cut, and counts them when the list is full", () => {
		const long = "a".repeat(70);
		const rows = Array.from({ length: MAX_UPDATE_PEERS + 2 }, (_, index) => unmet({ wanted: `${long}${index}` }));
		const found = added(...rows);
		assert.strictEqual(found.added.length, MAX_UPDATE_PEERS);
		assert.strictEqual(found.omitted, 2);
		assert.strictEqual(added(rows[0] as UnmetPeer, rows[1] as UnmetPeer).added.length, 2);
	});

	it("waits no longer than a minute for one reading", () => {
		assert.strictEqual(PEER_READING_SECONDS, 60);
	});

	it("counts an entry the contract cannot hold, and gives it no place", () => {
		const bad = [
			unmet({ importer: "packages/é" }),
			unmet({ importer: 'packages/"a"' }),
			unmet({ dependency: "d".repeat(215) }),
			unmet({ wanted: "" }),
			unmet({ found: "file:a\\b" }),
		];
		assert.deepStrictEqual(added(...bad), { checked: true, added: [], omitted: bad.length });
		const full = Array.from({ length: MAX_UPDATE_PEERS }, (_, index) => unmet({ importer: `z/${index}` }));
		const mixed = added(...bad, ...full);
		assert.strictEqual(mixed.added.length, MAX_UPDATE_PEERS);
		assert.strictEqual(mixed.omitted, bad.length);
	});

	/** Text a lockfile can hold: anything, a long run of anything, and what the contract refuses. */
	const Text = Schema.Struct({ piece: Schema.String, times: Schema.Literals([0, 1, 2, 90]) });
	const text = ({ piece, times }: typeof Text.Type): string => piece.repeat(times);
	const Row = Schema.Struct({
		importer: Text,
		dependency: Text,
		wanted: Text,
		found: Schema.optionalKey(Text),
		declaredBy: Text,
	});

	it.prop("builds a report from any rows, losing none unsaid", [Schema.Array(Row)], ([rows]) => {
		const peers = added(
			...rows.map((row) => ({
				importer: text(row.importer),
				dependency: text(row.dependency),
				wanted: text(row.wanted),
				...(row.found === undefined ? {} : { found: text(row.found) }),
				declaredBy: text(row.declaredBy),
			})),
		);
		written(peers);
		assert.strictEqual(peers.added.length + peers.omitted === 0, rows.length === 0);
	});

	it.effect.prop(
		"builds a report from any lockfile text in a peer's place",
		[Text, Text],
		([name, range]) =>
			Effect.gen(function* () {
				const lockfile = DOM_UNMET.replace(
					"      react: ^18.2.0",
					() => `      ${JSON.stringify(text(name))}: ${JSON.stringify(text(range))}`,
				);
				const reading = yield* read(single(lockfile));
				written(comparePeers(Option.some([]), reading));
			}),
		{ arbitrary: { runs: 40 } },
	);
});

describe("the time of a reading", () => {
	/** A rules lookup that never answers. */
	const hanging = (timeoutSeconds: number | undefined, wait: number) =>
		Effect.gen(function* () {
			const fiber = yield* logged(
				readPeers("/repo", "after", timeoutSeconds).pipe(
					Effect.provide(WorkspaceCatalogs.layerTest({ peerDependencyRules: () => Effect.never }), { local: true }),
					Effect.provide(repository(single(MET))),
				),
			).pipe(Effect.forkChild({ startImmediately: true }));
			yield* TestClock.adjust(`${wait - 1} seconds`);
			const early = fiber.pollUnsafe();
			yield* TestClock.adjust("1 second");
			return { early, ...(yield* Fiber.join(fiber)) };
		});

	for (const [name, timeoutSeconds, limit] of [
		["its own bound where the operation has none", undefined, PEER_READING_SECONDS],
		["its own bound where the operation's is longer", 3600, PEER_READING_SECONDS],
		["the operation's where that is shorter", 30, 30],
	] as const) {
		it.effect(`ends at ${name}`, () =>
			Effect.gen(function* () {
				const { early, value, lines } = yield* hanging(timeoutSeconds, limit);
				assert.isUndefined(early);
				assert.isTrue(Option.isNone(value));
				assert.deepStrictEqual(lines, [
					`The peers after the update could not be checked: it did not finish within ${limit} seconds`,
				]);
			}),
		);
	}
});
