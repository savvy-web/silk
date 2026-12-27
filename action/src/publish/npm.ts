/**
 * One `npm publish` of one tarball to one registry, by the npm `operations/npm-child.ts` pinned.
 *
 * @remarks
 * No `--tag` is passed, so the version goes to `latest` and npm keeps refusing to move `latest` to a lower version,
 * which any tag named on the command line turns off. A built manifest's `publishConfig.tag` does the same, so packing
 * refuses one. Provenance is what the plan's target says: the kit passes `--provenance` for npm's own registry alone, and a
 * target without it gets `--provenance=false`, because trusted publishing otherwise turns it on by itself.
 *
 * A failure is an answer: npm's text is for a person, and whether it said the version is already there is the one thing
 * read from it. The text is what npm printed (`PublishError.output`); when npm was killed or never ran there is none,
 * and `messageWithOutput()` answers the failure with what the command error caught. It is not redacted beyond the
 * runner's masks, so a caller prints it and never logs it through Effect, whose entries a span records.
 *
 * @module publish/npm
 */

import type { PackagePublish } from "@effected/npm";
import { NpmExecutor } from "@effected/npm";
import type { Context } from "effect";
import { Effect } from "effect";
import type { PackageTarget } from "../contract/packages.js";
import { sameRegistryAs } from "../contract/packages.js";

/** How one publish ended. */
export type NpmAnswer =
	| { readonly _tag: "Published" }
	| { readonly _tag: "Refused"; readonly alreadyPublished: boolean; readonly output: string };

// npm's own check before it sends and the public registry's refusal ("cannot publish over"), and a conflict as a
// private registry answers it. Not "previously published" alone: npm's refusal to move `latest` says that too.
const ALREADY_PUBLISHED = /cannot publish over|version already exists|already present|\bE409\b|EPUBLISHCONFLICT/iu;

/**
 * A registry's address as npm and the credential it looks up need it: as a URL reads it, with exactly one trailing
 * slash. npm searches under `new URL(".", registry)`, so a path written without the slash would be looked up under its
 * parent, and a credential written under another case of the host or with a default port would not be found.
 */
export const registryFor = (registry: string): string => `${sameRegistryAs(registry)}/`;

/**
 * Publishes `tarball` to the target's registry. Never fails.
 *
 * @remarks
 * `workload` says the user configuration holds the job's identity for this registry: npm is given no way to mint one of
 * its own, no retries, since a minted credential's failure does not clear within a run, and no provenance, whatever the
 * target says.
 */
export const publishTarball = (
	publish: Context.Service.Shape<typeof PackagePublish>,
	tarball: string,
	target: PackageTarget,
	workload = false,
): Effect.Effect<NpmAnswer> => {
	const provenance = target.provenance && !workload;
	const extra = [...(provenance ? [] : ["--provenance=false"]), ...(workload ? ["--fetch-retries=0"] : [])];
	return publish
		.publishTarball(tarball, {
			registry: registryFor(target.registry),
			access: target.access,
			provenance,
			tokenAuth: workload,
			...(extra.length === 0 ? {} : { executor: NpmExecutor.ambient.withExtraArgs(extra) }),
		})
		.pipe(
			Effect.match({
				onSuccess: (): NpmAnswer => ({ _tag: "Published" }),
				onFailure: (error): NpmAnswer => {
					const output = error.output ?? error.messageWithOutput();
					return { _tag: "Refused", alreadyPublished: ALREADY_PUBLISHED.test(output), output };
				},
			}),
		);
};
