/**
 * The order a release's packages are published in.
 *
 * @module artifacts/order
 */

import { Result } from "effect";

/** A package as the order sees it: its name and the packages of the release it needs. */
export interface Ordered {
	readonly name: string;
	/** Its dependencies and optional dependencies: each must be published before it. */
	readonly dependsOn: ReadonlyArray<string>;
	/** Its required peer dependencies: each is published before it when that can be had. */
	readonly peers: ReadonlyArray<string>;
	/** The peers its manifest marks optional: taken after every required one. */
	readonly optionalPeers: ReadonlyArray<string>;
}

/** The order, and what each package ends up depending on. */
export interface ReleaseOrder {
	readonly names: ReadonlyArray<string>;
	/** Each name's `dependsOn` and the peers kept, all of them earlier in `names`. */
	readonly dependsOn: ReadonlyMap<string, ReadonlyArray<string>>;
	/** The peers that order nothing, since keeping one would close a circle. */
	readonly leftOut: ReadonlyArray<{ readonly name: string; readonly peer: string }>;
}

/** Whether `from` needs `to`, through however many others. */
const reaches = (edges: ReadonlyMap<string, ReadonlyArray<string>>, from: string, to: string): boolean => {
	const seen = new Set<string>();
	const queue = [...(edges.get(from) ?? [])];
	for (const name of queue) {
		if (name === to) return true;
		if (seen.has(name)) continue;
		seen.add(name);
		queue.push(...(edges.get(name) ?? []));
	}
	return false;
};

/**
 * The names with every dependency before what depends on it, and the order given otherwise.
 *
 * @remarks
 * A circle of `dependsOn` has no order, and none is picked: the failure names every package that depends on itself,
 * through however many others, in the order given. A package that only depends on a circle is not named.
 *
 * A peer dependency never blocks a release. Each is added only when it closes no circle: the required ones first, then
 * the optional, each by the package's name and then the peer's, so the same release drops the same ones whatever order
 * the plan lists it in. A name that is not one of `packages` is ignored.
 */
export const releaseOrder = (
	packages: ReadonlyArray<Ordered>,
): Result.Result<ReleaseOrder, { readonly cycle: ReadonlyArray<string> }> => {
	const listed = new Set(packages.map((each) => each.name));
	const edges = new Map(
		packages.map((each) => [each.name, each.dependsOn.filter((name) => listed.has(name))] as const),
	);
	const cycle = packages.map((each) => each.name).filter((name) => reaches(edges, name, name));
	if (cycle.length > 0) return Result.fail({ cycle });

	const byName = new Map(packages.map((each) => [each.name, each] as const));
	const leftOut: Array<{ readonly name: string; readonly peer: string }> = [];
	for (const kind of ["peers", "optionalPeers"] as const) {
		for (const name of [...listed].sort()) {
			for (const peer of [...(byName.get(name)?.[kind] ?? [])].sort()) {
				const needed = edges.get(name) ?? [];
				if (peer === name || !listed.has(peer) || needed.includes(peer)) continue;
				if (reaches(edges, peer, name)) leftOut.push({ name, peer });
				else edges.set(name, [...needed, peer]);
			}
		}
	}

	const placed = new Set<string>();
	// With no circle, some package left to place has every dependency placed.
	while (placed.size < listed.size) {
		const next = packages.find(
			(each) => !placed.has(each.name) && (edges.get(each.name) ?? []).every((name) => placed.has(name)),
		);
		if (next === undefined) break;
		placed.add(next.name);
	}
	return Result.succeed({ names: [...placed], dependsOn: edges, leftOut });
};
