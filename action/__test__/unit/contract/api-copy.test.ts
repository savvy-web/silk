import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";

/**
 * The contract exists twice until silk takes the npm package: here, and in `packages/sdk/src/plan` of savvy-web/api.
 * The api copy's fixtures are the documents its copy generates, so they are compared with the ones published here.
 *
 * The api checkout is the sibling `../api` of this repository, or the directory `SILK_API_CHECKOUT` names (relative to
 * the repository root). Without one that holds the fixtures, as in CI, the comparison is skipped.
 */
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const fixtures = join(resolve(repoRoot, process.env.SILK_API_CHECKOUT ?? "../api"), "packages/sdk/__test__/fixtures");

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

describe.skipIf(!existsSync(fixtures))("the api copy of the contract", () => {
	for (const name of ["plan", "action", "packages", "changes"]) {
		it(`generates the ${name}.json published here`, () => {
			assert.deepStrictEqual(read(join(repoRoot, "schemas/6.0", `${name}.json`)), read(join(fixtures, `${name}.json`)));
		});
	}
});
