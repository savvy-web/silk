/**
 * Step: publish an earlier run's packed files.
 *
 * @remarks
 * The files are downloaded and every listed tarball is checked before anything is published (`publish/files.ts`). Then
 * each package, in the plan's order, goes to each of its registries: the registry is read, `publish/decide.ts` says
 * what to do, and `publish/npm.ts` does it, with the npm setup installed and the id-token request variables that
 * trusted publishing needs. The action runs no command of the plan or the repository here.
 *
 * The waits for versions refused as already published share five minutes for the whole run; once they are spent, one
 * more read decides.
 *
 * A registry the workflow lists in `identity-registries` gets the job's identity as its credential
 * (`publish/identity.ts`). npm's own registry gets the id-token request variables, for trusted publishing. Any other
 * gets neither. Every read is anonymous. On a listed registry the step also refuses a version lower than `latest`
 * itself, since npm's own check is off there.
 *
 * A version that is already there with our digest is `present`, even for a package that a changed file or an unmet
 * dependency would keep back; one with an unmet dependency still holds its dependents back.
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

import type { ActionEnvironment, ActionOutputs, OidcTokenIssuer, ToolInstaller } from "@effected/github-actions";
import { NpmRegistry, classifyRegistry } from "@effected/npm";
import { SemVer } from "@effected/semver";
import type { FileSystem, Path, Redacted } from "effect";
import { Clock, Duration, Effect, Option, Result, Schedule } from "effect";
import type { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { parseApiUrl } from "../bot/api-url.js";
import { Reporter } from "../bot/reporter.js";
import type { PackageTarget, ReleasePackage } from "../contract/packages.js";
import type { PlanPublish } from "../contract/plan.js";
import type { PublishConclusion, PublishReason } from "../contract/result.js";
import { PublishOutcome } from "../contract/result.js";
import {
	formatLatestIsHigher,
	formatNpmPublishOutput,
	formatPublishOutcome,
	formatPublishUnwritable,
	formatRegistryUnreadable,
	formatVersionsNotCompared,
} from "../format.js";
import type { PinnedNpm } from "../operations/npm-child.js";
import { pinnedPublish } from "../operations/npm-child.js";
import type { Seen } from "../publish/decide.js";
import { decide } from "../publish/decide.js";
import { PublishStepError, differingPackages, downloadFiles } from "../publish/files.js";
import { publishWithIdentity } from "../publish/identity.js";
import type { NpmAnswer } from "../publish/npm.js";
import { publishTarball } from "../publish/npm.js";

/** How long a registry is waited on to show a version, and how often it is asked. */
const VISIBILITY_WAIT = Duration.minutes(5);
const VISIBILITY_POLL = "10 seconds";

/** What the step runs against. `pathPrepends` holds the npm setup installed, then the runtimes. */
export interface PublishContext extends Omit<PinnedNpm, "trustedPublishing"> {
	/** The job's `token` input, which the download is made with. */
	readonly token: Option.Option<Redacted.Redacted<string>>;
	/** The `identity-registries` input: a registry's address to the audience of its identity token. */
	readonly identityRegistries: ReadonlyMap<string, string>;
}

/** Publishes one tarball with what its registry takes; `undefined` when no credential could be made and npm never ran. */
type Npm<E, R> = (tarball: string, target: PackageTarget) => Effect.Effect<NpmAnswer | undefined, E, R>;

/** How one target ended. */
interface End {
	readonly conclusion: PublishConclusion;
	readonly reason?: PublishReason;
}

const failure = (reason: PublishReason): End => ({ conclusion: "failed", reason });

/** Whether an end leaves the package not on its registry. */
export const isLost = ({ conclusion }: Pick<End, "conclusion">): boolean =>
	conclusion === "failed" || conclusion === "held-back";

/**
 * One read of the version route, for a version or for `latest`. A registry that cannot be read is `undefined`, with a
 * warning, never an absence.
 */
const lookUp = (name: string, version: string, registry: string, retries: number) =>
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
const read = readWith(2);
/** One try, for a read that is repeated anyway. */
const glance = readWith(0);

/**
 * Asks for each of `waiting`, round after round, until `ask` says it is done with or `until` has passed. There is at
 * least one read, and none follows one that ends past the deadline. The one read that may start after the deadline is
 * the first of a round, when the poll's sleep before it crossed the deadline.
 */
const askAgain = <A, E, R>(waiting: ReadonlyArray<A>, until: number, ask: (each: A) => Effect.Effect<boolean, E, R>) =>
	Effect.gen(function* () {
		let left = waiting;
		while (true) {
			const still: Array<A> = [];
			for (const each of left) {
				if (!(yield* ask(each))) still.push(each);
				if ((yield* Clock.currentTimeMillis) >= until) return;
			}
			if (still.length === 0) return;
			left = still;
			yield* Effect.sleep(VISIBILITY_POLL);
		}
	});

/** What is left of the run's one wait for versions refused as already published. */
interface Budget {
	left: number;
}

/** Waits for the version out of `budget`; answers what was seen last. */
const awaitVersion = (name: string, version: string, registry: string, budget: Budget) =>
	Effect.gen(function* () {
		const started = yield* Clock.currentTimeMillis;
		let seen: Seen = { _tag: "Unreadable" };
		yield* askAgain([name], started + budget.left, () =>
			Effect.map(glance(name, version, registry), (found) => {
				seen = found;
				return found._tag === "Present";
			}),
		);
		budget.left = Math.max(0, budget.left - ((yield* Clock.currentTimeMillis) - started));
		return seen as Seen;
	});

/** How a version that is there ended: ours, as `ours`, or another's. */
const there = (
	seen: Extract<Seen, { readonly _tag: "Present" }>,
	target: PackageTarget,
	ours: "present" | "published" = "present",
): End => (seen.integrity === target.integrity ? { conclusion: ours } : failure("digest-differs"));

/**
 * The end of a publish that would move `latest` back, or `undefined` when it would not. For a listed registry alone:
 * npm reads the package with the credential before it publishes, the registry refuses that read, and npm takes the
 * package to have no versions. Read before the credential is made, anonymously, as every read is.
 */
const behindLatest = (name: string, version: string, registry: string) =>
	Effect.gen(function* () {
		const found = yield* lookUp(name, "latest", registry, 2);
		if (found === undefined) return failure("registry-unreadable");
		if (Option.isNone(found)) return undefined;
		const latest = found.value.version;
		const compared = Result.all([SemVer.parseResult(latest), SemVer.parseResult(version)]);
		if (Result.isFailure(compared)) {
			yield* Effect.logWarning(formatVersionsNotCompared(name, registry, latest, version));
			return failure("registry-unreadable");
		}
		const [held, ours] = compared.success;
		if (held.compare(ours) <= 0) return undefined;
		yield* Effect.logWarning(formatLatestIsHigher(name, registry, latest, version));
		return failure("refused");
	});

/** Publishes one tarball the registry did not have, and says how that ended. */
const send = <E, R>(
	publish: Npm<E, R>,
	directory: string,
	pkg: ReleasePackage,
	target: PackageTarget,
	budget: Budget,
) =>
	Effect.gen(function* () {
		const { name, registry } = target;
		const answer = yield* publish(`${directory}/${target.file}`, target);
		if (answer === undefined) return failure("refused");
		if (answer._tag === "Published") {
			const seen = yield* glance(name, pkg.version, registry);
			if (seen._tag !== "Present") return { conclusion: "accepted" } satisfies End;
			return there(seen, target, "published");
		}
		yield* Effect.logWarning(formatNpmPublishOutput(name, registry, answer.output));
		// The answer may be what was lost: the registry says what happened.
		const after = yield* read(name, pkg.version, registry);
		if (after._tag === "Present") return there(after, target);
		if (answer.alreadyPublished) {
			const shown = yield* awaitVersion(name, pkg.version, registry, budget);
			if (shown._tag === "Present") return there(shown, target);
			return failure(shown._tag === "Absent" ? "not-visible" : "registry-unreadable");
		}
		return failure(after._tag === "Absent" ? "refused" : "registry-unreadable");
	});

/** Why what a package depends on keeps it back on one registry; `undefined` when nothing does. */
const unmetDependency = (pkg: ReleasePackage, registry: string, lost: ReadonlySet<string>) =>
	Effect.gen(function* () {
		if (pkg.dependsOn.some((name) => lost.has(name))) {
			return { conclusion: "held-back", reason: "dependency-failed" } satisfies End;
		}
		for (const required of pkg.requires) {
			const seen = yield* read(required.name, required.version, registry);
			if (seen._tag === "Absent") return { conclusion: "held-back", reason: "dependency-missing" } satisfies End;
			if (seen._tag === "Unreadable") return failure("registry-unreadable");
		}
		return undefined;
	});

/**
 * How one package ends on one registry, given what is already known to be wrong, and whether what depends on it must be
 * held back. A version that is there with our digest is `present` whatever is wrong, and is still held against its
 * dependents when a dependency of its own is unmet.
 */
const publishTarget = <E, R>(
	publish: Npm<E, R>,
	directory: string,
	pkg: ReleasePackage,
	target: PackageTarget,
	differing: ReadonlySet<string>,
	lost: ReadonlySet<string>,
	budget: Budget,
	listed: boolean,
) =>
	Effect.gen(function* () {
		const unmet = yield* unmetDependency(pkg, target.registry, lost);
		const blocked = differing.has(pkg.name) ? failure("file-differs") : unmet;
		const ended = (end: End) => ({ end, lost: unmet !== undefined || isLost(end) });
		const seen = yield* read(target.name, pkg.version, target.registry);
		const decided = decide(seen, target.integrity);
		if (decided === "present") return ended({ conclusion: decided });
		if (blocked !== undefined) return ended(blocked);
		switch (decided) {
			case "publish": {
				const behind = listed ? yield* behindLatest(target.name, pkg.version, target.registry) : undefined;
				return ended(behind ?? (yield* send(publish, directory, pkg, target, budget)));
			}
			case "digest-differs":
			case "registry-unreadable":
				return ended(failure(decided));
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
	| ActionOutputs
	| ChildProcessSpawner.ChildProcessSpawner
	| Digest.Digest
	| FileSystem.FileSystem
	| HttpClient.HttpClient
	| NpmRegistry
	| OidcTokenIssuer
	| Path.Path
	| Reporter
	| ToolInstaller
> =>
	Effect.scoped(
		Effect.gen(function* () {
			const reporter = yield* Reporter;
			const directory = yield* downloadFiles(spec, context.token, context.tempDirectory);
			const differing = yield* differingPackages(directory, spec.packages);
			const pinned = (trustedPublishing: boolean) =>
				pinnedPublish({ ...context, trustedPublishing }).pipe(
					Effect.mapError(() => new PublishStepError({ message: formatPublishUnwritable() })),
				);
			// Two configurations of one npm: the id-token request variables go to npm's own registry alone.
			const trusted = yield* pinned(true);
			const plain = yield* pinned(false);
			const audienceOf = (target: PackageTarget) =>
				context.identityRegistries.get(parseApiUrl(target.registry) ?? target.registry);
			const npm = (tarball: string, target: PackageTarget) => {
				const audience = audienceOf(target);
				if (audience !== undefined) {
					return publishWithIdentity(plain, tarball, target, audience, context.npmrc ?? "");
				}
				const { publish } = classifyRegistry(target.registry) === "npm" ? trusted : plain;
				return publishTarball(publish, tarball, target);
			};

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
			const budget: Budget = { left: Duration.toMillis(VISIBILITY_WAIT) };
			const waiting: Array<{ readonly at: number; readonly pkg: ReleasePackage; readonly target: PackageTarget }> = [];
			for (const pkg of spec.packages) {
				for (const target of pkg.targets) {
					const { end, lost: held } = yield* publishTarget(
						npm,
						directory,
						pkg,
						target,
						differing,
						lost,
						budget,
						audienceOf(target) !== undefined,
					);
					const at = outcomes.length;
					yield* report(at, outcomeOf(pkg, target, end));
					if (held) lost.add(pkg.name);
					if (end.conclusion === "accepted") waiting.push({ at, pkg, target });
				}
			}

			// One wait for all of them.
			if (waiting.length > 0) {
				const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(VISIBILITY_WAIT);
				yield* askAgain(waiting, until, ({ at, pkg, target }) =>
					Effect.gen(function* () {
						const seen = yield* glance(target.name, pkg.version, target.registry);
						if (seen._tag !== "Present") return false;
						yield* report(at, outcomeOf(pkg, target, there(seen, target, "published")));
						return true;
					}),
				);
			}
			return outcomes;
		}),
	);
