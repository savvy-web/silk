/**
 * One `npm publish` of one tarball to one registry, by the npm `operations/npm-child.ts` pinned.
 *
 * @remarks
 * No `--tag` is passed, so the version goes to `latest` and npm keeps refusing to move `latest` to a lower version,
 * which any tag named on the command line turns off. A built manifest's `publishConfig.tag` does the same, so packing
 * refuses one. Provenance is what the plan's target says: the kit passes `--provenance` for npm's own registry alone, and a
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

// npm's own check before it sends and the public registry's refusal ("cannot publish over"), and a conflict as a
// private registry answers it. Not "previously published" alone: npm's refusal to move `latest` says that too.
const ALREADY_PUBLISHED = /cannot publish over|version already exists|already present|\bE409\b|EPUBLISHCONFLICT/iu;

/** Publishes `tarball` to the target's registry. Never fails. */
export const publishTarball = (
	publish: Context.Service.Shape<typeof PackagePublish>,
	tarball: string,
	target: PackageTarget,
): Effect.Effect<NpmAnswer> =>
	publish
		.publishTarball(tarball, {
			registry: target.registry,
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
