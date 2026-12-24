/**
 * One publish to a registry that takes the job's own identity as the credential.
 *
 * @remarks
 * The registry accepts `pnpr_workload_<jwt>`, the job's identity token for its audience, to publish and for nothing
 * else. The token is minted here, right before npm runs, masked by the kit, written to that npm's own user
 * configuration and taken out again when npm ends, so that no later npm run finds it.
 *
 * @module publish/identity
 */

import { ActionsRegistryCredential } from "@effected/github-actions";
import { Effect, FileSystem } from "effect";
import type { PackageTarget } from "../contract/packages.js";
import { formatCredentialUnwritable, formatNoIdentity, formatNoProvenance } from "../format.js";
import type { pinnedPublish } from "../operations/npm-child.js";
import { publishTarball, registryFor } from "./npm.js";

/** The registry's prefix for an identity token. */
const PREFIX = "pnpr_workload_";

/**
 * Publishes `tarball` with the job's identity for `audience`, through the npm `pinned`, whose user configuration holds
 * `npmrc` before and after. Answers `undefined`, with the reason logged, when there is no credential and npm never ran.
 */
export const publishWithIdentity = (
	pinned: Effect.Success<ReturnType<typeof pinnedPublish>>,
	tarball: string,
	target: PackageTarget,
	audience: string,
	npmrc: string,
) =>
	Effect.gen(function* () {
		const { publish, userconfig } = pinned;
		/** Logs why there is no credential and answers that there is none. */
		const without = (why: string) => Effect.as(Effect.logWarning(why), undefined);
		const credential = yield* ActionsRegistryCredential.workload({ audience, prefix: PREFIX }).pipe(
			Effect.catch((error) => without(formatNoIdentity(target.name, target.registry, error.message))),
		);
		if (credential === undefined) return undefined;
		const written = yield* publish
			.setupAuth({ registry: registryFor(target.registry), credential, npmrcPath: userconfig })
			.pipe(
				Effect.as(true),
				Effect.catch((error) => without(formatCredentialUnwritable(target.name, target.registry, error.message))),
			);
		if (!written) return undefined;
		if (target.provenance) yield* Effect.logWarning(formatNoProvenance(target.name, target.registry));
		return yield* publishTarball(publish, tarball, target, true);
	}).pipe(
		// A configuration that cannot be emptied would hand the credential to the next run: stop instead.
		Effect.ensuring(
			Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.orDie(fs.writeFileString(pinned.userconfig, npmrc))),
		),
	);
