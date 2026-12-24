/**
 * Step: publish an earlier run's packed files.
 *
 * @remarks
 * The files are downloaded and every listed tarball is checked before anything is published (`publish/files.ts`). Then
 * each package, in the plan's order, goes to each of its registries: the registry is read, `publish/decide.ts` says
 * what to do, and `publish/npm.ts` does it, with the npm setup installed and the id-token request variables that
 * trusted publishing needs. The action runs no command of the plan or the repository here.
 *
 * A package that was not published is an answer, not a failure of this step: each target gets a `PublishOutcome` with a
 * closed reason, sent as `package-finished` before the next is started, so a run that dies loses at most the one it was
 * busy with. Nothing is ever unpublished, overwritten or tagged but `latest`.
 *
 * A version npm took and does not show yet is `accepted`, a success; when all are through, they are waited for together
 * and each that shows is reported again, as `published`.
 *
 * Failure posture: fail-the-job when nothing could be started (`PublishStepError`).
 *
 * @module steps/publish
 */

import type { ActionEnvironment, ToolInstaller } from "@effected/github-actions";
import { NpmRegistry } from "@effected/npm";
import type { FileSystem, Path, Redacted } from "effect";
import { Clock, Duration, Effect, Option, Schedule } from "effect";
import type { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { Reporter } from "../bot/reporter.js";
import type { PackageTarget, ReleasePackage } from "../contract/packages.js";
import type { PlanPublish } from "../contract/plan.js";
import type { PublishConclusion, PublishReason } from "../contract/result.js";
import { PublishOutcome } from "../contract/result.js";
import {
	formatNpmPublishOutput,
	formatPublishOutcome,
	formatPublishUnwritable,
	formatRegistryUnreadable,
} from "../format.js";
import type { PinnedNpm } from "../operations/npm-child.js";
import { pinnedPublish } from "../operations/npm-child.js";
import type { Seen } from "../publish/decide.js";
import { decide } from "../publish/decide.js";
import { PublishStepError, differingPackages, downloadFiles } from "../publish/files.js";
import { publishTarball } from "../publish/npm.js";

/** How long a registry is waited on to show a version, and how often it is asked. */
const VISIBILITY_WAIT = Duration.minutes(5);
const VISIBILITY_POLL = "10 seconds";

/** What the step runs against. `pathPrepends` holds the npm setup installed, then the runtimes. */
export interface PublishContext extends Omit<PinnedNpm, "trustedPublishing"> {
	/** The job's `token` input, which the download is made with. */
	readonly token: Option.Option<Redacted.Redacted<string>>;
}

/** How one target ended. */
interface End {
	readonly conclusion: PublishConclusion;
	readonly reason?: PublishReason;
}

const failure = (reason: PublishReason): End => ({ conclusion: "failed", reason });

/** One read of a version. A registry that cannot be read is `Unreadable`, with a warning, never `Absent`. */
const readWith =
	(retries: number) =>
	(name: string, version: string, registry: string): Effect.Effect<Seen, never, NpmRegistry> =>
		Effect.gen(function* () {
			const registries = yield* NpmRegistry;
			const found = yield* registries
				.version(name, version, { registry })
				.pipe(
					Effect.timeout("30 seconds"),
					Effect.retry({ times: retries, schedule: Schedule.exponential("500 millis") }),
				);
			return Option.match(found, {
				onNone: (): Seen => ({ _tag: "Absent" }),
				onSome: ({ integrity }): Seen => ({ _tag: "Present", integrity }),
			});
		}).pipe(
			Effect.catch((error) =>
				Effect.as(Effect.logWarning(formatRegistryUnreadable(name, version, registry, error.message)), {
					_tag: "Unreadable",
				} as const),
			),
		);

/** Three tries, for a read something depends on. */
const read = readWith(2);
/** One try, for a read that is repeated anyway. */
const glance = readWith(0);

/** Asks until the version is there or the wait is over; answers what was seen last. */
const awaitVersion = (name: string, version: string, registry: string) =>
	Effect.gen(function* () {
		const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(VISIBILITY_WAIT);
		let seen = yield* glance(name, version, registry);
		while (seen._tag !== "Present" && (yield* Clock.currentTimeMillis) < until) {
			yield* Effect.sleep(VISIBILITY_POLL);
			seen = yield* glance(name, version, registry);
		}
		return seen;
	});

/** How a version that is there ended: ours, or another's. */
const there = (seen: Extract<Seen, { readonly _tag: "Present" }>, target: PackageTarget): End =>
	seen.integrity === target.integrity ? { conclusion: "present" } : failure("digest-differs");

/** Publishes one tarball the registry did not have, and says how that ended. */
const send = (
	publish: Effect.Success<ReturnType<typeof pinnedPublish>>,
	directory: string,
	pkg: ReleasePackage,
	target: PackageTarget,
) =>
	Effect.gen(function* () {
		const { name, registry } = target;
		const answer = yield* publishTarball(publish, `${directory}/${target.file}`, target);
		if (answer._tag === "Published") {
			const seen = yield* glance(name, pkg.version, registry);
			if (seen._tag !== "Present") return { conclusion: "accepted" } satisfies End;
			const end = there(seen, target);
			return end.conclusion === "present" ? ({ conclusion: "published" } satisfies End) : end;
		}
		yield* Effect.logWarning(formatNpmPublishOutput(name, registry, answer.output));
		// The answer may be what was lost: the registry says what happened.
		const after = yield* read(name, pkg.version, registry);
		if (after._tag === "Present") return there(after, target);
		if (answer.alreadyPublished) {
			const shown = yield* awaitVersion(name, pkg.version, registry);
			if (shown._tag === "Present") return there(shown, target);
			return failure(shown._tag === "Absent" ? "not-visible" : "registry-unreadable");
		}
		return failure(after._tag === "Absent" ? "refused" : "registry-unreadable");
	});

/** How one package ends on one registry, given what is already known to be wrong. */
const publishTarget = (
	publish: Effect.Success<ReturnType<typeof pinnedPublish>>,
	directory: string,
	pkg: ReleasePackage,
	target: PackageTarget,
	differing: ReadonlySet<string>,
	lost: ReadonlySet<string>,
) =>
	Effect.gen(function* () {
		if (differing.has(pkg.name)) return failure("file-differs");
		if (pkg.dependsOn.some((name) => lost.has(name))) {
			return { conclusion: "held-back", reason: "dependency-failed" } satisfies End;
		}
		for (const required of pkg.requires) {
			const seen = yield* read(required.name, required.version, target.registry);
			if (seen._tag === "Absent") return { conclusion: "held-back", reason: "dependency-missing" } satisfies End;
			if (seen._tag === "Unreadable") return failure("registry-unreadable");
		}
		const seen = yield* read(target.name, pkg.version, target.registry);
		const decided = decide(seen, target.integrity);
		switch (decided) {
			case "publish":
				return yield* send(publish, directory, pkg, target);
			case "present":
				return { conclusion: decided } satisfies End;
			case "digest-differs":
			case "registry-unreadable":
				return failure(decided);
		}
	});

/** Publishes the plan's packages. See the module doc. */
export const runPublish = (
	spec: PlanPublish,
	context: PublishContext,
): Effect.Effect<
	ReadonlyArray<PublishOutcome>,
	PublishStepError,
	| ActionEnvironment
	| ChildProcessSpawner.ChildProcessSpawner
	| Digest.Digest
	| FileSystem.FileSystem
	| HttpClient.HttpClient
	| NpmRegistry
	| Path.Path
	| Reporter
	| ToolInstaller
> =>
	Effect.scoped(
		Effect.gen(function* () {
			const reporter = yield* Reporter;
			const directory = yield* downloadFiles(spec, context.token, context.tempDirectory);
			const differing = yield* differingPackages(directory, spec.packages);
			const publish = yield* pinnedPublish({ ...context, trustedPublishing: true }).pipe(
				Effect.mapError(() => new PublishStepError({ message: formatPublishUnwritable() })),
			);

			const outcomes: Array<PublishOutcome> = [];
			/** Records `outcome` at `at` and sends it, before anything else is started. */
			const report = (at: number, outcome: PublishOutcome) =>
				Effect.gen(function* () {
					outcomes[at] = outcome;
					yield* Effect.logInfo(formatPublishOutcome(outcome));
					yield* reporter.emit({ type: "package-finished", outcome });
				});
			const outcomeOf = (pkg: ReleasePackage, target: PackageTarget, end: End) =>
				new PublishOutcome({ name: pkg.name, version: pkg.version, registry: target.registry, ...end });

			const lost = new Set<string>();
			let waiting: Array<{ readonly at: number; readonly pkg: ReleasePackage; readonly target: PackageTarget }> = [];
			for (const pkg of spec.packages) {
				for (const target of pkg.targets) {
					const end = yield* publishTarget(publish, directory, pkg, target, differing, lost);
					const at = outcomes.length;
					yield* report(at, outcomeOf(pkg, target, end));
					if (end.conclusion === "failed" || end.conclusion === "held-back") lost.add(pkg.name);
					if (end.conclusion === "accepted") waiting.push({ at, pkg, target });
				}
			}

			// One wait for all of them.
			const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(VISIBILITY_WAIT);
			while (waiting.length > 0 && (yield* Clock.currentTimeMillis) < until) {
				yield* Effect.sleep(VISIBILITY_POLL);
				const still: typeof waiting = [];
				for (const each of waiting) {
					const { at, pkg, target } = each;
					const seen = yield* glance(target.name, pkg.version, target.registry);
					if (seen._tag !== "Present") {
						still.push(each);
						continue;
					}
					const end = there(seen, target);
					yield* report(at, outcomeOf(pkg, target, end.conclusion === "present" ? { conclusion: "published" } : end));
				}
				waiting = still;
			}
			return outcomes;
		}),
	);
