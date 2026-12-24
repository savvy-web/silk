import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";

/**
 * The contract exists twice until silk takes the npm package: here, and in `packages/sdk/src/plan` of savvy-web/api.
 * The api copy's fixtures are the documents its copy generates, so they are compared with the ones published here.
 *
 * The api checkout is the directory `SILK_API_CHECKOUT` names (relative to the repository root). There is no default:
 * a stale sibling checkout must not break a local run. Without the variable, or when the directory holds no fixtures,
 * the comparison is skipped.
 */
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const checkout = process.env.SILK_API_CHECKOUT;
const fixtures =
	checkout === undefined || checkout === ""
		? undefined
		: join(resolve(repoRoot, checkout), "packages/sdk/__test__/fixtures");

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

describe.skipIf(fixtures === undefined || !existsSync(fixtures))("the api copy of the contract", () => {
	for (const name of ["plan", "action", "packages", "changes"]) {
		it(`generates the ${name}.json published here`, () => {
			assert.deepStrictEqual(
				read(join(repoRoot, "schemas/6.0", `${name}.json`)),
				read(join(fixtures ?? "", `${name}.json`)),
			);
		});
	}
});
