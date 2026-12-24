import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { isPublished } from "@savvy-web/silk-core";
import type { RawPackageJson } from "../../src/services/SilkPublishability.js";
import { SilkPublishability } from "../../src/services/SilkPublishability.js";

// silk-core's table, loaded by URL (its tsconfig root is not this one's) so the two answers cannot drift apart.
const TABLE_PATH = join(import.meta.dirname, "..", "..", "..", "core", "__test__", "utils", "publishing-table.ts");
const { PUBLISHING_TABLE } = (await import(pathToFileURL(TABLE_PATH).href)) as {
	readonly PUBLISHING_TABLE: ReadonlyArray<
		readonly [label: string, manifest: RawPackageJson | Record<string, unknown>, published: boolean]
	>;
};

describe("SilkPublishability.detect agrees with silk-core's isPublished", () => {
	it("control: the table has both answers", () => {
		assert.sameMembers([...new Set(PUBLISHING_TABLE.map(([, , published]) => published))], [true, false]);
	});

	it.each(PUBLISHING_TABLE)("%s", (_label, manifest, published) => {
		assert.strictEqual(SilkPublishability.detect("@okfit/cli", manifest as RawPackageJson, null).length > 0, published);
		assert.strictEqual(isPublished(manifest), published);
	});
});
