/**
 * The required peer dependencies an update leaves unmet that were not unmet before it.
 *
 * @remarks
 * Two readings, {@link readPeers} before the update writes anything and after its install, then the pure
 * {@link comparePeers}. A reading is the kit's `PeerCheck.run` over that moment's `pnpm-lock.yaml`, with that
 * moment's peer dependency rules, catalogs and workspace packages. A lockfile records none of the three well enough:
 * it keeps no `peerDependencyRules`, and no peers of a workspace package, so a `link:` to one is judged only from its
 * manifest and the catalogs its ranges name. **Give each reading its own workspace services**: the kit memoizes
 * catalogs and discovery.
 *
 * **Never clean by default.** A lookup that fails, a report the kit does not call complete (`supported`,
 * `unresolvedImporters`, `unverified`), or a lockfile the kit would read only in part (see `passedOver`) is no
 * reading, and then nothing is compared. It fails nothing.
 *
 * **What makes a peer the same peer** is the importer, the dependency and the name of the package that asks for it.
 * The range it wants, the version found and the asking package's own version are left out: all three move when an
 * update moves a package whose peer was unmet already, and counting that would hold every later update of a
 * repository with one old problem. The asking package's name is kept, because a second package asking for an unmet
 * dependency is a problem the repository did not have. {@link comparePeers} also counts a peer that had a wrong
 * version and now has none, and a second instance of the asking package. What this cannot see is one old unmet peer
 * that moved further from its range.
 *
 * As `pnpm peers check`, it says nothing of a workspace package's own peers, only of what a package that depends on
 * it lacks, and it skips a range or a version that is not semver.
 *
 * @module update/peers
 */

import { Lockfile } from "@effected/lockfiles";
import { PackageJsonFormat } from "@effected/package-json";
import { PeerDependencyRules } from "@effected/pnpm";
import type { PeerCheckOptions } from "@effected/workspaces";
import { PeerCheck, WorkspaceCatalogs, WorkspaceDiscovery } from "@effected/workspaces";
import { Effect, FileSystem, Option, Path } from "effect";
import { formatUpdatePeersUnchecked } from "../format.js";

/** One unmet peer an update added, as the report holds it. */
export interface AddedPeer {
	/** The workspace path, `.` for the root. */
	readonly importer: string;
	readonly dependency: string;
	readonly wanted: string;
	/** Absent when none is installed. */
	readonly found?: string;
}

/** What the report says of an update's peers. */
export interface UpdatePeers {
	/** Whether both readings were complete. `added` is empty when not. */
	readonly checked: boolean;
	readonly added: ReadonlyArray<AddedPeer>;
}

/** A required peer that is unmet, and the package that asks for it. */
export interface UnmetPeer extends AddedPeer {
	readonly declaredBy: string;
}

/** The required unmet peers at one moment, or none when they could not all be looked up. */
export type PeerReading = Option.Option<ReadonlyArray<UnmetPeer>>;

/**
 * What a reading judges the lockfile of the repository at `root` against: its rules, catalogs and members, and the
 * importers the lockfile has to hold. A repository that is no workspace has none of them and the importer `.`.
 */
const surroundingsOf = (root: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const manifest = yield* fs
			.readFileString(path.join(root, "package.json"))
			.pipe(Effect.flatMap(PackageJsonFormat.parseObject));
		if (!(yield* fs.exists(path.join(root, "pnpm-workspace.yaml"))) && manifest.workspaces === undefined) {
			return { options: { peerDependencyRules: PeerDependencyRules.empty }, importers: ["."] };
		}
		const catalogs = yield* WorkspaceCatalogs;
		const discovery = yield* WorkspaceDiscovery;
		const bound = (yield* discovery.info()).root;
		if (path.resolve(bound) !== path.resolve(root)) {
			return yield* Effect.fail(new Error(`the workspace services are bound to ${bound}, not ${root}`));
		}
		const workspacePackages = yield* discovery.listPackages();
		const options: PeerCheckOptions = {
			peerDependencyRules: yield* catalogs.peerDependencyRules(),
			catalogs: yield* catalogs.set(),
			workspacePackages,
		};
		return { options, importers: workspacePackages.map((pkg) => pkg.relativePath) };
	});

/**
 * Why the check would not look at everything, though the report would not say so.
 *
 * With `sharedWorkspaceLockfile: false` each member has a lockfile of its own, and the root's holds only `.`. And
 * `PeerCheck` finds what the root depends on as `name@version`, which an `npm:` alias is not, so it passes over an
 * aliased dependency in silence while any other one is found.
 */
const passedOver = (lockfile: Lockfile, importers: ReadonlyArray<string>): string | undefined => {
	const absent = importers.filter((importer) => Option.isNone(lockfile.importer(importer)));
	if (absent.length > 0) return `not in the lockfile: ${absent.join(", ")}`;
	const instances = new Set(lockfile.packages.map((pkg) => pkg.instanceId));
	const lost = Option.match(lockfile.importer("."), {
		onNone: () => [],
		onSome: (rootImporter) =>
			rootImporter.dependencies.filter(
				({ name, version, peerSuffix }) =>
					version !== undefined &&
					!version.startsWith("link:") &&
					!instances.has(`${name}@${version}${peerSuffix ?? ""}`),
			),
	});
	return lost.length === 0
		? undefined
		: `root dependency ${lost.map(({ name }) => name).join(", ")} resolves to no package of the lockfile`;
};

/** Why `report` is not a whole answer, or nothing when it is one. */
const incomplete = (report: PeerCheck): string | undefined => {
	if (!report.supported) return "the lockfile records no peer resolution";
	if (report.unresolvedImporters.length > 0) return `unresolved importers: ${report.unresolvedImporters.join(", ")}`;
	return report.unverified.length > 0 ? report.unverified.join(", ") : undefined;
};

/**
 * Read the required unmet peers of the repository at `root`, which `WorkspaceDiscovery` and `WorkspaceCatalogs` are
 * bound to; a reading with services bound elsewhere is no reading. Never fails.
 *
 * @param when - Which of the two readings this is, for the log.
 */
export const readPeers = (
	root: string,
	when: "before" | "after",
): Effect.Effect<PeerReading, never, FileSystem.FileSystem | Path.Path | WorkspaceDiscovery | WorkspaceCatalogs> => {
	const unchecked = (why: string) => Effect.as(Effect.logWarning(formatUpdatePeersUnchecked(when, why)), Option.none());
	return Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const text = yield* fs.readFileString(path.join(root, "pnpm-lock.yaml"));
		const lockfile = yield* Lockfile.parse(text, { format: "pnpm" });
		const { options, importers } = yield* surroundingsOf(root);
		const report = PeerCheck.run(lockfile, options);
		const why = passedOver(lockfile, importers) ?? incomplete(report);
		if (why !== undefined) return yield* unchecked(why);
		return Option.some(
			report.required.map(
				({ importer, dependency, wanted, found, parents }): UnmetPeer => ({
					importer,
					dependency,
					wanted,
					...(found === null ? {} : { found }),
					declaredBy: parents.at(-1)?.name ?? "",
				}),
			),
		);
	}).pipe(
		Effect.catch((error) => unchecked(error.message)),
		Effect.catchDefect((defect) => unchecked(String(defect))),
	);
};

const samePeer = ({ importer, dependency, declaredBy }: UnmetPeer): string =>
	JSON.stringify([importer, dependency, declaredBy]);

/** What tells the rows of one peer apart. */
const rowOf = ({ wanted, found }: UnmetPeer): string => JSON.stringify([wanted, found]);

const byPeer = (peers: ReadonlyArray<UnmetPeer>) => {
	const grouped = new Map<string, Map<string, UnmetPeer>>();
	for (const peer of peers) {
		const rows = grouped.get(samePeer(peer)) ?? new Map<string, UnmetPeer>();
		grouped.set(samePeer(peer), rows.set(rowOf(peer), peer));
	}
	return grouped;
};

/**
 * What `after` has that `before` did not, each row once, sorted.
 *
 * Of a peer that was unmet before, a row is named in two cases. It has nothing installed and no row before lacked it.
 * Or the peer has more distinct rows than it had, and then every row that is not word for word one of before is
 * named, one whose range only moved in the same update among them. As many rows as before or fewer, moved or not, is
 * nothing new.
 */
export const comparePeers = (before: PeerReading, after: PeerReading): UpdatePeers => {
	if (Option.isNone(before) || Option.isNone(after)) return { checked: false, added: [] };
	const had = byPeer(before.value);
	const added = new Map<string, AddedPeer>();
	for (const [key, rows] of byPeer(after.value)) {
		const old = had.get(key);
		for (const [row, peer] of rows) {
			const isNew =
				old === undefined ||
				(peer.found === undefined && [...old.values()].every((each) => each.found !== undefined)) ||
				(rows.size > old.size && !old.has(row));
			if (!isNew) continue;
			const { declaredBy: _, ...shown } = peer;
			added.set(JSON.stringify([shown.importer, shown.dependency, shown.wanted, shown.found]), shown);
		}
	}
	const sorted = [...added].sort(([a], [b]) => (a < b ? -1 : 1));
	return { checked: true, added: sorted.map(([, row]) => row) };
};
