/**
 * What an update moves a repository to: each version and dependency the inventory holds, against the plan's rules,
 * the registry and the release age.
 *
 * @remarks
 * Three passes. The first reads the inventory against the plan and finds each place that may move. The second asks
 * the registry, once a package. The third decides, with no effect.
 *
 * The rules of selection:
 *
 * - `versions` are written as given, older or newer. An npm package among them (pnpm, Biome) must exist and be old
 *   enough; a runtime is not an npm package and is not asked about.
 * - `latest` is the `latest` tag, or the newest version below it that is old enough. Never a downgrade.
 * - A range prefers the version tagged `latest`, as npm and pnpm do (see `choose`). Never a downgrade; a current
 *   version above the whole range is held as `outside-range`.
 * - A prerelease is taken only when the current version is one or the range names one.
 * - `^`, `~` and an exact version keep their form; a partial `^3` or `~1.2` is written in full. A config dependency
 *   is written bare. Another specifier is held as `unsupported-range`. A `catalog:`,
 *   `workspace:`, file, link, git or URL specifier is not a version and is left alone, with no word.
 * - A peer follows a dependency of its own manifest that moved, never down.
 *
 * Two things are pnpm's and not the kit's: a `name@version` exclude, which the kit's gate reads as a name, and
 * passing a package whose registry states no publish time.
 *
 * The report's lists are cut to the contract's bounds; the edits never are.
 *
 * @module update/resolve
 */

import type { NpmRegistry } from "@effected/npm";
import { DependencySpecifier } from "@effected/npm";
import { ReleaseAgeGate } from "@effected/pnpm";
import { Range, SemVer, VersionSpecifier } from "@effected/semver";
import type { UpdateHeldReason, UpdateMoveKind, UpdateOperation } from "@savvy-web/sdk/plan";
import { MAX_UPDATE_MOVES, MAX_VERSION_TEXT_LENGTH, UpdateHeld, UpdateMove } from "@savvy-web/sdk/plan";
import { Clock, Effect, Glob, Result } from "effect";
import type { DependencySection, Inventory, ReleaseAge } from "./inventory.js";
import { BIOME } from "./inventory.js";
import type { PackageFacts, PackageQuestion } from "./registry.js";
import { readPackage } from "./registry.js";
import { cutList, reportText } from "./text.js";

/** A package that could not be resolved. */
export interface ResolveFailure {
	readonly kind: UpdateMoveKind;
	readonly name: string;
	readonly reason: "not-found" | "unreadable";
	/** Why, in the kit's words; empty when a registry has no such package or version. */
	readonly detail: string;
}

/** One value to write. */
export type Edit =
	| {
			readonly _tag: "Manifest";
			/** Relative to the workspace root. */
			readonly file: string;
			readonly path: ReadonlyArray<string | number>;
			readonly value: string;
	  }
	| { readonly _tag: "ConfigDependency"; readonly name: string; readonly value: string };

/** What an update is to do. */
export interface Resolution {
	readonly moves: ReadonlyArray<UpdateMove>;
	readonly held: ReadonlyArray<UpdateHeld>;
	readonly failed: ReadonlyArray<ResolveFailure>;
	readonly edits: ReadonlyArray<Edit>;
	/** The dependencies with a held version, from the whole list and not the cut one. */
	readonly heldDependencies: ReadonlySet<string>;
	/** The `configDependencies` names of the operation that the repository does not declare. */
	readonly unmatched: ReadonlyArray<string>;
	/** How many moves and held entries the contract's bounds left out of the report. */
	readonly omitted: { readonly moves: number; readonly held: number };
}

/** The contract's bound of a package name, which it does not export. */
const MAX_NAME_LENGTH = 214;
const RUNTIMES: ReadonlyArray<string> = ["node", "bun", "deno"];
const UPDATED_SECTIONS: ReadonlyArray<DependencySection> = ["dependencies", "devDependencies", "optionalDependencies"];
const REWRITTEN_OPERATORS: ReadonlyArray<string> = ["", "^", "~"];
const KINDS: ReadonlyArray<UpdateMoveKind> = ["runtime", "package-manager", "config-dependency", "dependency", "peer"];
const CONCURRENCY = 10;

type Rule =
	| { readonly _tag: "latest" }
	| { readonly _tag: "range"; readonly range: string }
	| { readonly _tag: "exact"; readonly version: string };

const ruleOf = (target: string): Rule => (target === "latest" ? { _tag: "latest" } : { _tag: "range", range: target });

/** One place a package's version is written. */
interface Occurrence {
	readonly kind: UpdateMoveKind;
	readonly name: string;
	/** What the report says it has. */
	readonly from: string;
	readonly current: SemVer;
	readonly rule: Rule;
	/** What is written for a chosen version, and what the report says it has then. */
	readonly write: (version: string) => { readonly to: string; readonly edit: Edit };
	/** The manifest of a dependency, whose peer may follow it. */
	readonly file?: string;
}

/** A dependency that moved, for the peers of its manifest. */
interface Moved {
	readonly file: string;
	readonly name: string;
	readonly from: SemVer;
	readonly to: SemVer;
}

/** What the three passes add to, before it is cut and cleaned. */
interface Draft {
	readonly moves: Array<{ kind: UpdateMoveKind; name: string; from: string; to: string }>;
	readonly held: Array<{
		kind: UpdateMoveKind;
		name: string;
		current: string;
		newest: string | undefined;
		reason: UpdateHeldReason;
	}>;
	readonly failed: Array<ResolveFailure>;
	readonly edits: Array<Edit>;
}

/** An order no host's locale changes. */
const byCodeUnit = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

/** The rule of the exact name, else of the matching pattern with the most characters that are not `*`. */
const ruleFor = <A>(rules: Readonly<Record<string, A>> | undefined, name: string): A | undefined => {
	if (rules === undefined) return undefined;
	if (Object.hasOwn(rules, name)) return rules[name];
	const literal = (pattern: string) => pattern.replaceAll("*", "").length;
	// A run of stars is one star: in the contract neither crosses a slash.
	const [best] = Object.keys(rules)
		.filter((pattern) => pattern.includes("*") && Glob.match(Glob.make(pattern.replace(/\*+/g, "*")), name))
		.sort((a, b) => literal(b) - literal(a) || byCodeUnit(a, b));
	return best === undefined ? undefined : rules[best];
};

const parsed = (version: string): SemVer | undefined => {
	const result = SemVer.parseResult(version);
	return Result.isSuccess(result) ? result.success : undefined;
};

/** `^3`, `~1.2`, `^3.x`: an operator over a version that stops short of its patch. */
const PARTIAL = /^([\^~])(\d+)(?:\.(\d+|[xX*]))?(?:\.[xX*])?$/;

/** One operator and one version, a partial one as the lowest it names, or nothing. */
export const single = (specifier: string): { readonly operator: string; readonly version: SemVer } | undefined => {
	const result = VersionSpecifier.parseResult(specifier);
	if (Result.isSuccess(result)) return result.success;
	const partial = PARTIAL.exec(specifier);
	if (partial === null) return undefined;
	const [, operator = "", major, minor] = partial;
	const version = parsed(`${major}.${/^\d+$/.test(minor ?? "") ? minor : "0"}.0`);
	return version === undefined ? undefined : { operator, version };
};

/** An integrity suffix belongs to the version it was written for. */
const withoutIntegrity = (specifier: string): string => specifier.replace(/\+.*$/, "");

/** A specifier that names a version at all: the others are not an update's to touch. */
const isVersioned = (specifier: string): boolean =>
	["range", "tag", "npm", "unknown"].includes(DependencySpecifier.protocolOf(specifier));

const manifestEdit = (file: string, path: ReadonlyArray<string | number>, value: string): Edit => ({
	_tag: "Manifest",
	file,
	path,
	value,
});

/** Each place the plan may move, and into `draft` what cannot be rewritten whatever the registry says. */
const occurrencesOf = (inventory: Inventory, operation: UpdateOperation, draft: Draft): ReadonlyArray<Occurrence> => {
	const occurrences: Array<Occurrence> = [];
	const unsupported = (kind: UpdateMoveKind, name: string, current: string, newest?: string) =>
		draft.held.push({ kind, name, current, newest, reason: "unsupported-range" });
	const versions: Readonly<Record<string, string | undefined>> = { ...operation.versions };

	for (const runtime of inventory.runtimes) {
		const version = RUNTIMES.includes(runtime.name) ? versions[runtime.name] : undefined;
		// A runtime is written bare: what reads `devEngines.runtime` next takes no operator.
		if (version === undefined || runtime.specifier === version) continue;
		const current = single(runtime.specifier);
		if (current === undefined) {
			unsupported("runtime", runtime.name, runtime.specifier, version);
			continue;
		}
		occurrences.push({
			kind: "runtime",
			name: runtime.name,
			from: runtime.specifier,
			current: current.version,
			rule: { _tag: "exact", version },
			write: (chosen) => ({ to: chosen, edit: manifestEdit("package.json", runtime.path, chosen) }),
		});
	}

	const { pnpm, biome } = operation.versions;
	if (pnpm !== undefined) {
		for (const entry of inventory.pnpm) {
			const written = withoutIntegrity(entry.specifier);
			const current = single(written);
			if (current === undefined || !REWRITTEN_OPERATORS.includes(current.operator)) {
				unsupported("package-manager", "pnpm", written, pnpm);
				continue;
			}
			if (current.version.toString() === pnpm) continue;
			occurrences.push({
				kind: "package-manager",
				name: "pnpm",
				from: written,
				current: current.version,
				rule: { _tag: "exact", version: pnpm },
				write: (chosen) => {
					const to = `${current.operator}${chosen}`;
					const value = entry.field === "packageManager" ? `pnpm@${to}` : to;
					return { to, edit: manifestEdit("package.json", entry.path, value) };
				},
			});
		}
	}

	const configured = operation.configDependencies;
	for (const { name, specifier } of inventory.configDependencies) {
		// No map at all moves every one to latest; a map moves only what it names.
		const target = configured === undefined ? "latest" : Object.hasOwn(configured, name) ? configured[name] : undefined;
		if (target === undefined) continue;
		const written = withoutIntegrity(specifier ?? "?");
		// pnpm writes no operator here any more: one that is there is dropped when the version moves.
		const current = single(written);
		if (current === undefined || !REWRITTEN_OPERATORS.includes(current.operator)) {
			unsupported("config-dependency", name, written);
			continue;
		}
		occurrences.push({
			kind: "config-dependency",
			name,
			from: written,
			current: current.version,
			rule: ruleOf(target),
			write: (chosen) => ({ to: chosen, edit: { _tag: "ConfigDependency", name, value: chosen } }),
		});
	}

	for (const manifest of inventory.manifests) {
		for (const { section, name, specifier } of manifest.dependencies) {
			if (!UPDATED_SECTIONS.includes(section)) continue;
			// `versions.biome` outranks the dependency rules, and the catalog outranks it where one holds Biome.
			const pinned = name === BIOME ? biome : undefined;
			if (pinned !== undefined && inventory.catalogBiome !== undefined) continue;
			const target = pinned === undefined ? ruleFor(operation.dependencies, name) : undefined;
			const rule: Rule | undefined =
				pinned !== undefined ? { _tag: "exact", version: pinned } : target === undefined ? undefined : ruleOf(target);
			if (rule === undefined || !isVersioned(specifier)) continue;
			const current = single(specifier);
			if (current === undefined || !REWRITTEN_OPERATORS.includes(current.operator)) {
				unsupported("dependency", name, specifier);
				continue;
			}
			if (rule._tag === "exact" && current.version.toString() === rule.version) continue;
			occurrences.push({
				kind: "dependency",
				name,
				from: specifier,
				current: current.version,
				rule,
				file: manifest.file,
				write: (chosen) => {
					const to = `${current.operator}${chosen}`;
					return { to, edit: manifestEdit(manifest.file, [section, name], to) };
				},
			});
		}
	}

	return occurrences;
};

/** `minimumReleaseAgeExclude`: a name or a pattern, or a name and the versions of it that are exempt. */
const isExempt = (exclude: ReadonlyArray<string>, name: string, version: string): boolean =>
	exclude.some((entry) => {
		const at = entry.indexOf("@", 1);
		const pattern = at === -1 ? entry : entry.slice(0, at);
		if (!ReleaseAgeGate.matchesExclude(name, [pattern])) return false;
		return (
			at === -1 ||
			entry
				.slice(at + 1)
				.split("||")
				.some((exempt) => exempt.trim() === version)
		);
	});

/** Whether a version of a package is old enough, or exempt. */
const eligibility = (
	age: ReleaseAge,
	name: string,
	times: Readonly<Record<string, string>>,
	now: number,
): ((version: string) => boolean) => {
	if (age.minutes <= 0 || (age.ignoreMissingTime && Object.keys(times).length === 0)) return () => true;
	const gate = new ReleaseAgeGate({ ageMinutes: age.minutes, exclude: [] });
	return (version) =>
		isExempt(age.exclude, name, version) || gate.filterVersions([version], times, name, now).length > 0;
};

interface Candidate {
	readonly text: string;
	readonly version: SemVer;
}

const newest = (candidates: ReadonlyArray<Candidate>): Candidate | undefined =>
	candidates.reduce<Candidate | undefined>(
		(best, next) => (best === undefined || next.version.gt(best.version) ? next : best),
		undefined,
	);

interface Choice {
	readonly chosen?: string | undefined;
	readonly held: ReadonlyArray<{ readonly reason: UpdateHeldReason; readonly newest?: string | undefined }>;
}

/** The version one occurrence moves to, and what newer it does not get. */
const choose = (
	{ current, rule }: Occurrence,
	facts: Extract<PackageFacts, { _tag: "Published" }>,
	eligible: (version: string) => boolean,
): Choice => {
	if (rule._tag === "exact") {
		if (!facts.versions.includes(rule.version)) return { held: [{ reason: "not-found", newest: rule.version }] };
		return eligible(rule.version)
			? { chosen: rule.version, held: [] }
			: { held: [{ reason: "too-young", newest: rule.version }] };
	}

	const published = facts.versions.flatMap((text) => {
		const version = parsed(text);
		return version === undefined ? [] : [{ text, version }];
	});
	const tag = published.find((candidate) => candidate.text === facts.latest);
	const top = tag ?? newest(published.filter((candidate) => candidate.version.isStable));

	const range =
		rule._tag === "range" ? Range.parseResult(rule.range, { includePrerelease: current.isPrerelease }) : undefined;
	if (range !== undefined && Result.isFailure(range)) return { held: [{ reason: "unsupported-range" }] };
	if (range === undefined && top === undefined) return { held: [{ reason: "not-found" }] };

	// For `latest`: nothing above the tag, and no prerelease unless one is already used or the tag is one.
	const fits = (candidate: Candidate) =>
		range !== undefined
			? range.success.test(candidate.version)
			: top !== undefined &&
				candidate.version.lte(top.version) &&
				(candidate.version.isStable || current.isPrerelease || candidate.text === top.text);
	const fitting = published.filter(fits);
	if (range !== undefined && fitting.length === 0) return { held: [{ reason: "not-found", newest: top?.text }] };
	if (range !== undefined && !range.success.test(current) && fitting.every((c) => c.version.lt(current))) {
		return { held: [{ reason: "outside-range", newest: top?.version.gt(current) === true ? top.text : undefined }] };
	}

	// A range takes the newest version that fits and is old enough, never above the `latest` one unless the whole range
	// lies above it (the tag then names an older line): so the tagged version wins wherever it fits and is old enough.
	const cap =
		range !== undefined && tag !== undefined && fitting.some((c) => c.version.lte(tag.version))
			? tag.version
			: undefined;
	const newer = fitting.filter((c) => c.version.gt(current) && (cap === undefined || c.version.lte(cap)));
	const wanted = newest(newer);
	const chosen = newest(newer.filter((candidate) => eligible(candidate.text)));
	const held: Array<Choice["held"][number]> = [];
	if (wanted !== undefined && wanted.text !== chosen?.text) held.push({ reason: "too-young", newest: wanted.text });
	if (range !== undefined && top?.version.gt(wanted?.version ?? current) === true && !range.success.test(top.version)) {
		held.push({ reason: "outside-range", newest: top.text });
	}
	return { chosen: chosen?.text, held };
};

/** What each package must be asked, once a package. */
const questionsOf = (occurrences: ReadonlyArray<Occurrence>, age: ReleaseAge): ReadonlyArray<PackageQuestion> => {
	const questions = new Map<string, PackageQuestion>();
	for (const { name, kind, rule } of occurrences) {
		if (kind === "runtime") continue;
		questions.set(name, {
			name,
			tags: questions.get(name)?.tags === true || rule._tag !== "exact",
			// A whole-name exclude needs no times; a `name@version` one may not cover the version chosen.
			times: age.minutes > 0 && !ReleaseAgeGate.matchesExclude(name, age.exclude),
		});
	}
	return [...questions.values()];
};

/** The new peer range for a dependency that moved, or nothing to write. */
const peerOf = (
	mode: "every" | "minor",
	peer: { readonly operator: string; readonly version: SemVer },
	{ from, to }: Moved,
): string | undefined => {
	const minorMoved = to.major > from.major || (to.major === from.major && to.minor > from.minor);
	if (mode === "minor" && (!minorMoved || to.isPrerelease)) return undefined;
	const next = mode === "every" ? to : SemVer.of(to.major, to.minor, 0);
	return next.gt(peer.version) ? `${peer.operator}${next.toString()}` : undefined;
};

const followPeers = (
	inventory: Inventory,
	operation: UpdateOperation,
	moved: ReadonlyArray<Moved>,
	draft: Draft,
): void => {
	for (const manifest of inventory.manifests) {
		for (const { section, name, specifier } of manifest.dependencies) {
			if (section !== "peerDependencies" || !isVersioned(specifier)) continue;
			const mode = ruleFor(operation.peers, name);
			if (mode === undefined) continue;
			// A name in two sections of one manifest moves to one version: the peer follows the longest step there.
			const [follows] = moved
				.filter((entry) => entry.file === manifest.file && entry.name === name)
				.sort((a, b) => a.from.compare(b.from));
			if (follows === undefined) continue;
			const peer = single(specifier);
			if (peer === undefined || peer.operator === "=") {
				draft.held.push({
					kind: "peer",
					name,
					current: specifier,
					newest: undefined,
					reason: "unsupported-range",
				});
				continue;
			}
			const to = peerOf(mode, peer, follows);
			if (to === undefined) continue;
			draft.moves.push({ kind: "peer", name, from: specifier, to });
			draft.edits.push(manifestEdit(manifest.file, [section, name], to));
		}
	}
};

/** Sorted by kind, then name, with each entry once. */
const distinct = <A extends { readonly kind: UpdateMoveKind; readonly name: string }>(
	entries: ReadonlyArray<A>,
): ReadonlyArray<A> =>
	[...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).entries()]
		.sort(
			([keyA, a], [keyB, b]) =>
				KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || byCodeUnit(a.name, b.name) || byCodeUnit(keyA, keyB),
		)
		.map(([, entry]) => entry);

const report = (draft: Draft): Omit<Resolution, "unmatched"> => {
	const version = (text: string) => reportText(text, MAX_VERSION_TEXT_LENGTH);
	const name = (text: string) => reportText(text, MAX_NAME_LENGTH);
	const moves = cutList(distinct(draft.moves), MAX_UPDATE_MOVES);
	const held = cutList(distinct(draft.held), MAX_UPDATE_MOVES);
	return {
		moves: moves.kept.map(
			(move) =>
				new UpdateMove({ kind: move.kind, name: name(move.name), from: version(move.from), to: version(move.to) }),
		),
		held: held.kept.map(
			(entry) =>
				new UpdateHeld({
					kind: entry.kind,
					name: name(entry.name),
					current: version(entry.current),
					...(entry.newest === undefined ? {} : { newest: version(entry.newest) }),
					reason: entry.reason,
				}),
		),
		failed: distinct(draft.failed),
		heldDependencies: new Set(draft.held.filter((entry) => entry.kind !== "peer").map((entry) => entry.name)),
		edits: draft.edits,
		omitted: { moves: moves.omitted, held: held.omitted },
	};
};

/** The names `configDependencies` states and the repository has not: the plan's mistake, most likely. */
const unmatchedNames = (inventory: Inventory, operation: UpdateOperation): ReadonlyArray<string> => {
	const declared = new Set(inventory.configDependencies.map(({ name }) => name));
	return Object.keys(operation.configDependencies ?? {}).filter((name) => !declared.has(name));
};

/**
 * Resolve `operation` over `inventory`. It never fails: a package that cannot be resolved is held and named in
 * `failed`, and everything else still moves.
 */
export const resolve = (
	inventory: Inventory,
	operation: UpdateOperation,
): Effect.Effect<Resolution, never, NpmRegistry> =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const draft: Draft = { moves: [], held: [], failed: [], edits: [] };
		const occurrences = occurrencesOf(inventory, operation, draft);
		const facts = new Map(
			yield* Effect.forEach(
				questionsOf(occurrences, inventory.releaseAge),
				(question) => Effect.map(readPackage(inventory.npm, question), (found) => [question.name, found] as const),
				{ concurrency: CONCURRENCY },
			),
		);
		const moved: Array<Moved> = [];

		for (const occurrence of occurrences) {
			const { kind, name, from, rule, current } = occurrence;
			const hold = (reason: UpdateHeldReason, newer?: string) =>
				draft.held.push({ kind, name, current: from, newest: newer, reason });
			const accept = (chosen: string) => {
				const { to, edit } = occurrence.write(chosen);
				draft.moves.push({ kind, name, from, to });
				draft.edits.push(edit);
				const next = parsed(chosen);
				if (occurrence.file !== undefined && next?.gt(current) === true) {
					moved.push({ file: occurrence.file, name, from: current, to: next });
				}
			};

			if (kind === "runtime" && rule._tag === "exact") {
				accept(rule.version);
				continue;
			}
			const found = facts.get(name);
			if (found === undefined) continue;
			if (found._tag !== "Published") {
				const reason = found._tag === "NotFound" ? "not-found" : "unreadable";
				hold(reason);
				draft.failed.push({ kind, name, reason, detail: found._tag === "Unreadable" ? found.detail : "" });
				continue;
			}
			const choice = choose(occurrence, found, eligibility(inventory.releaseAge, name, found.times, now));
			if (choice.chosen !== undefined) accept(choice.chosen);
			for (const entry of choice.held) {
				hold(entry.reason, entry.newest);
				if (entry.reason === "not-found") draft.failed.push({ kind, name, reason: "not-found", detail: "" });
			}
		}

		followPeers(inventory, operation, moved, draft);
		return { ...report(draft), unmatched: unmatchedNames(inventory, operation) };
	});
