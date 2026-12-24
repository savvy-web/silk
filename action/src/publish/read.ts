/**
 * The read of one version on one registry, which publishing and a dry run of packing share. Every read is anonymous.
 *
 * @module publish/read
 */

import { NpmRegistry } from "@effected/npm";
import { Effect, Option, Schedule } from "effect";
import { formatRegistryUnreadable } from "../format.js";
import type { Seen } from "./decide.js";

/**
 * One read of the version route, for a version or for `latest`. A registry that cannot be read is `undefined`, with a
 * warning, never an absence.
 */
export const lookUp = (name: string, version: string, registry: string, retries: number) =>
	Effect.gen(function* () {
		const registries = yield* NpmRegistry;
		return yield* registries
			.version(name, version, { registry })
			.pipe(
				Effect.timeout("30 seconds"),
				Effect.retry({ times: retries, schedule: Schedule.exponential("500 millis") }),
			);
	}).pipe(
		Effect.catch((error) =>
			Effect.as(Effect.logWarning(formatRegistryUnreadable(name, version, registry, error.message)), undefined),
		),
	);

/** One read of a version. A registry that cannot be read is `Unreadable`, never `Absent`. */
const readWith =
	(retries: number) =>
	(name: string, version: string, registry: string): Effect.Effect<Seen, never, NpmRegistry> =>
		Effect.map(lookUp(name, version, registry, retries), (found): Seen => {
			if (found === undefined) return { _tag: "Unreadable" };
			return Option.match(found, {
				onNone: (): Seen => ({ _tag: "Absent" }),
				onSome: ({ integrity }): Seen => ({ _tag: "Present", integrity }),
			});
		});

/** Three tries, for a read something depends on. */
export const read = readWith(2);
/** One try, for a read that is repeated anyway. */
export const glance = readWith(0);
