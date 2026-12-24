import { assert, describe, it } from "@effect/vitest";
import { EventEnvelope } from "../../../src/contract/event.js";
import {
	ActionIdentity,
	ChangesIdentity,
	ConfigIdentity,
	PLAN_SCHEMA_IDS,
	PLAN_VERSION,
	PackagesIdentity,
	PlanIdentity,
} from "../../../src/contract/identity.js";
import { RunResult } from "../../../src/contract/result.js";

/**
 * The contract is not versioned until the public announcement: one label, changed in place
 * (`docs/04-contract.md`, Versioning). The first label added after it turns this red: every listed label of the
 * current major must then be accepted by `decodePlan`, and `drift` goes back to its default.
 */
describe("PlanIdentity", () => {
	it("has one label, the one plan $schema decodePlan accepts, and asks for plan version 1.0", () => {
		assert.strictEqual(PlanIdentity.resolvedVersions.length, 1);
		assert.strictEqual(PLAN_VERSION, "1.0");
		assert.deepStrictEqual(PLAN_SCHEMA_IDS, [PlanIdentity.$id]);
	});
});

/**
 * The five hosted documents, served from savvy-web/silk under one version
 * directory, the file named by the document alone.
 */
describe("hosted identities", () => {
	const base = "https://raw.githubusercontent.com/savvy-web/silk/main/schemas";

	it("serves the five documents from schemas/6.0/", () => {
		assert.strictEqual(PlanIdentity.$id, `${base}/6.0/plan.json`);
		assert.strictEqual(ActionIdentity.$id, `${base}/6.0/action.json`);
		assert.strictEqual(ChangesIdentity.$id, `${base}/6.0/changes.json`);
		assert.strictEqual(PackagesIdentity.$id, `${base}/6.0/packages.json`);
		assert.strictEqual(ConfigIdentity.$id, `${base}/6.0/config.json`);
	});

	it("stamps the one action identity on both payloads the action sends: events and the run result", () => {
		const schemaOf = (fields: { readonly $schema: { readonly ast: unknown } }): unknown =>
			(fields.$schema.ast as { readonly literal: unknown }).literal;
		assert.strictEqual(schemaOf(EventEnvelope.fields), ActionIdentity.$id);
		assert.strictEqual(schemaOf(RunResult.fields), ActionIdentity.$id);
	});
});
