/**
 * The order a release's packages are published in.
 *
 * @module artifacts/order
 */

import { Result } from "effect";

/** A package as the order sees it: its name and the packages of the release it depends on. */
export interface Ordered {
	readonly name: string;
	readonly dependsOn: ReadonlyArray<string>;
}

/**
 * The names with every dependency before what depends on it, and the order given otherwise.
 *
 * @remarks
 * A circle has no order, and none is picked: the failure names every package that depends on itself, through however
 * many others, in the order given. A package that only depends on a circle is not named. A dependency that is not one
 * of `packages` is ignored.
 */
export const releaseOrder = (
	packages: ReadonlyArray<Ordered>,
): Result.Result<ReadonlyArray<string>, { readonly cycle: ReadonlyArray<string> }> => {
	const edges = new Map(packages.map((each) => [each.name, each.dependsOn] as const));
	const reachesItself = (start: string): boolean => {
		const seen = new Set<string>();
		const queue = [...(edges.get(start) ?? [])];
		for (const name of queue) {
			if (name === start) return true;
			if (seen.has(name)) continue;
			seen.add(name);
			queue.push(...(edges.get(name) ?? []));
		}
		return false;
	};
	const cycle = packages.map((each) => each.name).filter(reachesItself);
	if (cycle.length > 0) return Result.fail({ cycle });

	const placed = new Set<string>();
	// With no circle, some package left to place has every dependency placed.
	while (placed.size < edges.size) {
		const next = packages.find(
			(each) => !placed.has(each.name) && each.dependsOn.every((name) => placed.has(name) || !edges.has(name)),
		);
		if (next === undefined) break;
		placed.add(next.name);
	}
	return Result.succeed([...placed]);
};
