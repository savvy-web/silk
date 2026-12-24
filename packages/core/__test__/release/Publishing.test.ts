import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
	decodeTargetsBinding,
	isPrerelease,
	isPublished,
	provenanceForRegistry,
	receivesRelease,
	releaseChannelOf,
} from "../../src/index.js";
import { PUBLISHING_TABLE } from "../utils/publishing-table.js";

const BINDING = {
	groups: [{ id: "npm", name: "@okfit/cli", dir: "dist/prod/npm/pkg" }],
	targets: [
		{ id: "npm", group: "npm", name: "@okfit/cli", registry: "https://registry.npmjs.org", releases: "nightly" },
	],
};

describe("isPublished", () => {
	it.each(PUBLISHING_TABLE)("%s", (_label, manifest, published) => {
		assert.strictEqual(isPublished(manifest), published);
	});
});

describe("decodeTargetsBinding", () => {
	it.effect("decodes the binding and leaves an unknown releases value for releaseChannelOf to refuse", () =>
		Effect.gen(function* () {
			const binding = yield* decodeTargetsBinding(JSON.stringify(BINDING));
			assert.deepStrictEqual<unknown>(binding, BINDING);
		}),
	);

	it.effect.each([
		["text that is not JSON", "{ nope"],
		["a binding without targets", JSON.stringify({ groups: [] })],
	])("fails with SchemaError on %s", ([, json]) =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(decodeTargetsBinding(json));
			assert.strictEqual(error._tag, "SchemaError");
		}),
	);
});

describe("release channels", () => {
	it("reads a prerelease suffix and ignores build metadata", () => {
		assert.isTrue(isPrerelease("1.0.0-rc.1"));
		assert.isFalse(isPrerelease("1.0.0+build-7"));
	});

	it.each([
		["all", "1.0.0", true],
		["all", "1.0.0-rc.1", true],
		["stable", "1.0.0", true],
		["stable", "1.0.0-rc.1", false],
		["prerelease", "1.0.0", false],
		["prerelease", "1.0.0-rc.1", true],
	] as const)("a %s target and %s: %s", (releases, version, received) => {
		assert.strictEqual(receivesRelease(releases, version), received);
	});

	it.effect("reads an absent releases as all and refuses an unknown one", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* releaseChannelOf("@okfit/cli", "npm", undefined), "all");
			assert.strictEqual(yield* releaseChannelOf("@okfit/cli", "npm", "stable"), "stable");
			const error = yield* Effect.flip(releaseChannelOf("@okfit/cli", undefined, "nightly"));
			assert.strictEqual(error._tag, "ReleaseChannelError");
			assert.strictEqual(error.id, "(unkeyed)");
			assert.strictEqual(error.value, '"nightly"');
		}),
	);
});

describe("provenanceForRegistry", () => {
	it.each([
		["https://registry.npmjs.org/", true],
		["registry.npmjs.org", true],
		["https://NPM.pkg.github.com", true],
		["https://registry.savvyweb.systems/npm/~savvy/", false],
		["https://evil.example/registry.npmjs.org", false],
		["not a url", false],
	] as const)("%s: %s", (registry, provenance) => {
		assert.strictEqual(provenanceForRegistry(registry), provenance);
	});
});
