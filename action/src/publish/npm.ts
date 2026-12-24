/**
 * One `npm publish` of one tarball to one registry, by the npm `operations/npm-child.ts` pinned.
 *
 * @remarks
 * Always as `latest`, on the command line, so that nothing in the built manifest's `publishConfig` can pick another
 * tag. Provenance is what the plan's target says: the kit passes `--provenance` for npm's own registry alone, and a
 * target without it gets `--provenance=false`, because trusted publishing otherwise turns it on by itself.
 *
 * A failure is an answer: npm's text is for the log, and whether it said the version is already there is the one thing
 * read from it.
 *
 * @module publish/npm
 */

import type { PackagePublish } from "@effected/npm";
import { NpmExecutor } from "@effected/npm";
import type { Context } from "effect";
import { Effect } from "effect";
import type { PackageTarget } from "../contract/packages.js";

/** How one publish ended. */
export type NpmAnswer =
	| { readonly _tag: "Published" }
	| { readonly _tag: "Refused"; readonly alreadyPublished: boolean; readonly output: string };

// npm's own check before it sends, the public registry's refusal, and the one a private registry answers with.
const ALREADY_PUBLISHED = /cannot publish over|previously published|already present|EPUBLISHCONFLICT/iu;

/** Publishes `tarball` to the target's registry. Never fails. */
export const publishTarball = (
	publish: Context.Service.Shape<typeof PackagePublish>,
	tarball: string,
	target: PackageTarget,
): Effect.Effect<NpmAnswer> =>
	publish
		.publishTarball(tarball, {
			registry: target.registry,
			tag: "latest",
			access: target.access,
			provenance: target.provenance,
			...(target.provenance ? {} : { executor: NpmExecutor.ambient.withExtraArgs(["--provenance=false"]) }),
		})
		.pipe(
			Effect.match({
				onSuccess: (): NpmAnswer => ({ _tag: "Published" }),
				onFailure: (error): NpmAnswer => {
					const output = error.output ?? error.message;
					return { _tag: "Refused", alreadyPublished: ALREADY_PUBLISHED.test(output), output };
				},
			}),
		);
