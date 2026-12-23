import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { CHANGES_FILE, ChangesDocument, MAX_CHANGED_PATHS, MAX_CHANGES_BYTES } from "../../../src/contract/changes.js";
import { ChangesIdentity } from "../../../src/contract/identity.js";

/** The changes document: what an artifact of source `changes` holds. */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

const commit = "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51";

const valid: Json = {
	$schema: ChangesIdentity.$id,
	commit,
	files: [
		{ path: "README.md", content: "# Title\n" },
		{ path: "old.txt", deleted: true },
		{ path: "src/a.ts", content: "" },
	],
};

const decode = (input: unknown) => Schema.decodeUnknownEffect(ChangesDocument)(input, { onExcessProperty: "error" });

/** A document holding exactly these paths, each with empty content. */
const withPaths = (...paths: ReadonlyArray<string>): Json => ({
	...valid,
	files: paths.map((path) => ({ path, content: "" })),
});

describe("ChangesDocument", () => {
	it("fixes the file name and the limits", () => {
		assert.strictEqual(CHANGES_FILE, "changes.json");
		assert.strictEqual(MAX_CHANGED_PATHS, 2000);
		assert.strictEqual(MAX_CHANGES_BYTES, 10_000_000);
	});

	it.effect("encodes to plain JSON and decodes back", () =>
		Effect.gen(function* () {
			const decoded = yield* decode(valid);
			const encoded = yield* Schema.encodeUnknownEffect(ChangesDocument)(decoded);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), valid);
		}),
	);

	it.effect("accepts no files", () =>
		Effect.gen(function* () {
			const decoded = yield* decode({ ...valid, files: [] });
			assert.strictEqual(decoded.files.length, 0);
		}),
	);

	for (const path of [
		"a b.txt",
		'quote".txt',
		"line\nbreak",
		"ünï/cødé.txt",
		"back\\slash",
		".github/workflows/a.yml",
		"..a",
		"a..",
		"a/...",
		"C:x",
	]) {
		it.effect(`accepts the path ${JSON.stringify(path)}`, () =>
			Effect.gen(function* () {
				const decoded = yield* decode(withPaths(path));
				assert.strictEqual(decoded.files[0]?.path, path);
			}),
		);
	}

	it.effect("orders paths by code unit, not by locale", () =>
		Effect.gen(function* () {
			// "Z" is below "a" and U+FF21 is above the surrogate pair of U+1F600: both are code-unit order.
			yield* decode(withPaths("Z", "a", "\u{1F600}", "\uFF21"));
			const refused = yield* Effect.exit(decode(withPaths("a", "Z")));
			assert.strictEqual(refused._tag, "Failure");
		}),
	);

	const refusals: ReadonlyArray<readonly [string, Json]> = [
		["an empty path", withPaths("")],
		["an absolute path", withPaths("/etc/passwd")],
		["a trailing slash", withPaths("a/")],
		["a doubled slash", withPaths("a//b")],
		["a . segment", withPaths("a/./b")],
		["a .. segment", withPaths("../a")],
		["a .. segment after a line break", withPaths("a\n/../b")],
		["a NUL", withPaths("a\u0000b")],
		["a path twice", withPaths("a", "a")],
		[
			"a path both changed and deleted",
			{
				...valid,
				files: [
					{ path: "a", content: "" },
					{ path: "a", deleted: true },
				],
			},
		],
		["unsorted paths", withPaths("b", "a")],
		["a file with neither content nor deleted", { ...valid, files: [{ path: "a" }] }],
		["a file with both content and deleted", { ...valid, files: [{ path: "a", content: "", deleted: true }] }],
		["deleted: false", { ...valid, files: [{ path: "a", deleted: false }] }],
		["a short commit", { ...valid, commit: commit.slice(1) }],
		["an upper-case commit", { ...valid, commit: commit.toUpperCase() }],
		["another $schema", { ...valid, $schema: "https://example.com/changes.json" }],
		["an unknown key", { ...valid, extra: 1 }],
		[
			"more paths than the limit",
			withPaths(...Array.from({ length: MAX_CHANGED_PATHS + 1 }, (_, at) => String(at).padStart(5, "0"))),
		],
	];
	for (const [label, document] of refusals) {
		it.effect(`refuses ${label}`, () =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(decode(document));
				assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
			}),
		);
	}

	it.effect("accepts as many paths as the limit", () =>
		Effect.gen(function* () {
			const paths = Array.from({ length: MAX_CHANGED_PATHS }, (_, at) => String(at).padStart(5, "0"));
			const decoded = yield* decode(withPaths(...paths));
			assert.strictEqual(decoded.files.length, MAX_CHANGED_PATHS);
		}),
	);
});
