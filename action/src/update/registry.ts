/**
 * What a registry says of one package, asked of the registry and with the credential the repository's own npm
 * settings name for it.
 *
 * @remarks
 * `NpmRegistry` answers one question a request and each request reads the whole packument, so only what a decision
 * needs is asked: the versions always, the dist-tags for `latest` and for a range, the publish times when a release
 * age applies. A read that fails for a passing reason is tried once more. A read never fails: a registry that cannot
 * be read is `Unreadable`, which holds that package and no other. The detail is the kit's message, which names the package and the registry with its userinfo removed.
 *
 * @module update/registry
 */

import type { NpmConfig, RegistryReadError } from "@effected/npm";
import { NpmRegistry } from "@effected/npm";
import { DateTime, Effect, Option, Result, Schedule } from "effect";

/** What a decision needs to know of one package. */
export interface PackageQuestion {
	readonly name: string;
	readonly tags: boolean;
	readonly times: boolean;
}

/** What the registry said. */
export type PackageFacts =
	| {
			readonly _tag: "Published";
			readonly versions: ReadonlyArray<string>;
			/** The `latest` dist-tag, absent when the registry names none or it was not asked for. */
			readonly latest: string | undefined;
			/** Version to ISO-8601, empty when the registry states no times or they were not asked for. */
			readonly times: Readonly<Record<string, string>>;
	  }
	| { readonly _tag: "NotFound" }
	| { readonly _tag: "Unreadable"; readonly detail: string };

/** A broken connection, a rate limit or a server's own failure; a refusal or an absence is an answer. */
const isTransient = (error: RegistryReadError): boolean =>
	error.kind === "transport" || error.status === 429 || (error.status !== undefined && error.status >= 500);

const onceMore = <A>(read: Effect.Effect<A, RegistryReadError>) =>
	Effect.retry(read, { schedule: Schedule.spaced("1 second"), times: 1, while: isTransient });

/**
 * Read one package.
 *
 * @param npm - The repository's npm settings, or why they could not be read: then nothing is asked of any registry,
 *   since the package's own registry is not known.
 */
export const readPackage = (
	npm: Result.Result<NpmConfig, string>,
	question: PackageQuestion,
): Effect.Effect<PackageFacts, never, NpmRegistry> => {
	if (Result.isFailure(npm)) {
		return Effect.succeed({ _tag: "Unreadable", detail: npm.failure });
	}
	const target = npm.success.targetFor(question.name);
	return Effect.gen(function* () {
		const registry = yield* NpmRegistry;
		const versions = yield* onceMore(registry.versions(question.name, target));
		if (Option.isNone(versions)) return { _tag: "NotFound" } as const;
		const [tags, times] = yield* Effect.all(
			[
				question.tags ? onceMore(registry.distTags(question.name, target)) : Effect.succeedNone,
				question.times ? onceMore(registry.publishTimes(question.name, target)) : Effect.succeedNone,
			],
			{ concurrency: 2 },
		);
		return {
			_tag: "Published",
			versions: versions.value,
			latest: Option.getOrUndefined(tags)?.latest,
			times: Object.fromEntries(
				Option.getOrElse(times, () => []).map((entry) => [entry.version, DateTime.formatIso(entry.publishedAt)]),
			),
		} as const;
	}).pipe(Effect.catch((error) => Effect.succeed<PackageFacts>({ _tag: "Unreadable", detail: error.message })));
};
