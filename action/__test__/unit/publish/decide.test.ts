import { assert, describe, it } from "@effect/vitest";
import { decide } from "../../../src/publish/decide.js";

const OURS = "sha512-ours";

describe("decide", () => {
	it("publishes what the registry does not have", () => {
		assert.strictEqual(decide({ _tag: "Absent" }, OURS), "publish");
	});

	it("calls the same digest done", () => {
		assert.strictEqual(decide({ _tag: "Present", integrity: OURS }, OURS), "present");
	});

	it("refuses another digest, and a version that states none", () => {
		assert.strictEqual(decide({ _tag: "Present", integrity: "sha512-theirs" }, OURS), "digest-differs");
		assert.strictEqual(decide({ _tag: "Present", integrity: undefined }, OURS), "digest-differs");
	});

	it("never takes an unreadable registry for an empty one", () => {
		assert.strictEqual(decide({ _tag: "Unreadable" }, OURS), "registry-unreadable");
	});
});
