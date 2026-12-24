import { assert, describe, it } from "@effect/vitest";
import { Result } from "effect";
import { releaseOrder } from "../../../src/artifacts/order.js";

const of = (name: string, ...dependsOn: ReadonlyArray<string>) => ({ name, dependsOn });

const ordered = (packages: ReadonlyArray<ReturnType<typeof of>>) => Result.getOrThrow(releaseOrder(packages));

const circle = (packages: ReadonlyArray<ReturnType<typeof of>>) => {
	const result = releaseOrder(packages);
	assert.isTrue(Result.isFailure(result), "expected a circle");
	return Result.isFailure(result) ? result.failure.cycle : [];
};

describe("releaseOrder", () => {
	it("keeps the plan's order when nothing depends on anything", () => {
		assert.deepStrictEqual(ordered([of("c"), of("a"), of("b")]), ["c", "a", "b"]);
	});

	it("puts a dependency first and keeps the plan's order otherwise", () => {
		assert.deepStrictEqual(ordered([of("cli", "core"), of("x"), of("core"), of("y")]), ["x", "core", "cli", "y"]);
	});

	it("takes a chain from its end", () => {
		assert.deepStrictEqual(ordered([of("a", "b"), of("b", "c"), of("c")]), ["c", "b", "a"]);
	});

	it("names both packages of a circle, and not the one that only depends on it", () => {
		assert.deepStrictEqual(circle([of("app", "a"), of("a", "b"), of("free"), of("b", "a")]), ["a", "b"]);
	});

	it("names every package of every circle", () => {
		assert.deepStrictEqual(circle([of("a", "b"), of("c", "d"), of("b", "a"), of("d", "c")]), ["a", "c", "b", "d"]);
	});
});
