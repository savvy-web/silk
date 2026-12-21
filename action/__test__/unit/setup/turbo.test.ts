import { assert, describe, it } from "@effect/vitest";
import { PlanTurboCache } from "../../../src/contract/setup.js";
import { turboEnvironment } from "../../../src/setup/turbo.js";

describe("turboEnvironment", () => {
	it("gives Turbo the plan's address and token, under the team silk", () => {
		const turbo = new PlanTurboCache({ api: "https://turbo.example.test", token: "t0ken" });
		assert.deepStrictEqual(turboEnvironment(turbo), {
			TURBO_API: "https://turbo.example.test",
			TURBO_TOKEN: "t0ken",
			TURBO_TEAM: "silk",
		});
	});

	it("is empty with no Turbo access", () => {
		assert.deepStrictEqual(turboEnvironment(undefined), {});
	});
});
