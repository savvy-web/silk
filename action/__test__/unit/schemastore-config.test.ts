import { assert, describe, it } from "@effect/vitest";
import { ActionIdentity, ChangesIdentity, PackagesIdentity, PlanIdentity } from "@savvy-web/sdk/plan";
import config from "../../schemastore.config.js";

const base = "https://raw.githubusercontent.com/savvy-web/silk/main/schemas/6.0";

/**
 * The contract's identities are plain values in `@savvy-web/sdk/plan`, and the schema config makes the hosted schemas
 * from them. A payload names its identity's `$id`, so the document Silk generates must be served at that address.
 */
describe("the schema config", () => {
	const ids = Object.fromEntries(config.schemas.map((entry) => [entry.name, entry.hosted?.$id]));

	it("hosts each of the contract's documents at the address its payloads name", () => {
		for (const identity of [PlanIdentity, ActionIdentity, ChangesIdentity, PackagesIdentity]) {
			assert.strictEqual(ids[identity.name], identity.$id);
		}
	});

	it("serves the five documents from schemas/6.0/", () => {
		assert.deepStrictEqual(
			ids,
			Object.fromEntries(
				["plan", "action", "changes", "packages", "config"].map((name) => [name, `${base}/${name}.json`]),
			),
		);
	});
});
