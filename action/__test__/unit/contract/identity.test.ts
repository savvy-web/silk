import { assert, describe, it } from "@effect/vitest";
import { EventEnvelope } from "../../../src/contract/event.js";
import {
	ActionIdentity,
	ChangesIdentity,
	ConfigIdentity,
	PLAN_SCHEMA_IDS,
	PLAN_VERSION,
	PlanIdentity,
} from "../../../src/contract/identity.js";
import { RunResult } from "../../../src/contract/result.js";

/**
 * A tripwire for the next plan version bump. The bot answers with a plan at or
 * below the version the action sends (`docs/04-contract.md`, Versioning), so
 * the action must accept every listed label of its major.
 */
describe("PlanIdentity", () => {
	it("lists three plan versions, all accepted by decodePlan, and asks for 1.2", () => {
		assert.strictEqual(
			PlanIdentity.resolvedVersions.length,
			3,
			[
				"PlanIdentity lists another number of versions.",
				"The bot may answer with any plan at or below the version the action sends, so before this ships,",
				"make PLAN_SCHEMA_IDS (src/contract/identity.ts) hold the $schema of every label of the same major,",
				"then update this tripwire to the new count.",
			].join(" "),
		);
		assert.strictEqual(PLAN_VERSION, "1.2");
		assert.deepStrictEqual(PLAN_SCHEMA_IDS, [
			PlanIdentity.idFor("6.0"),
			PlanIdentity.idFor("6.1"),
			PlanIdentity.idFor("6.2"),
		]);
	});
});

/**
 * The four hosted documents, served from savvy-web/silk under one version
 * directory, the file named by the document alone.
 */
describe("hosted identities", () => {
	const base = "https://raw.githubusercontent.com/savvy-web/silk/main/schemas";

	it("serves the plan, action and changes documents from schemas/6.2/, and the unchanged config from schemas/6.0/", () => {
		assert.strictEqual(PlanIdentity.$id, `${base}/6.2/plan.json`);
		assert.strictEqual(ActionIdentity.$id, `${base}/6.2/action.json`);
		assert.strictEqual(ChangesIdentity.$id, `${base}/6.2/changes.json`);
		assert.strictEqual(ChangesIdentity.resolvedVersions.length, 1);
		assert.strictEqual(ConfigIdentity.$id, `${base}/6.0/config.json`);
	});

	it("stamps the one action identity on both payloads the action sends: events and the run result", () => {
		const schemaOf = (fields: { readonly $schema: { readonly ast: unknown } }): unknown =>
			(fields.$schema.ast as { readonly literal: unknown }).literal;
		assert.strictEqual(schemaOf(EventEnvelope.fields), ActionIdentity.$id);
		assert.strictEqual(schemaOf(RunResult.fields), ActionIdentity.$id);
	});
});
