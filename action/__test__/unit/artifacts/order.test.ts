import { assert, describe, it } from "@effect/vitest";
import { Result } from "effect";
import { releaseOrder } from "../../../src/artifacts/order.js";

const of = (
	name: string,
	dependsOn: ReadonlyArray<string> = [],
	peers: ReadonlyArray<string> = [],
	optionalPeers: ReadonlyArray<string> = [],
) => ({ name, dependsOn, peers, optionalPeers });

const ordered = (packages: ReadonlyArray<ReturnType<typeof of>>) => Result.getOrThrow(releaseOrder(packages)).names;

/** The peers that order nothing, as `name>peer`. */
const leftOut = (packages: ReadonlyArray<ReturnType<typeof of>>) =>
	Result.getOrThrow(releaseOrder(packages)).leftOut.map(({ name, peer }) => `${name}>${peer}`);

/** What each name ends up depending on. */
const edges = (packages: ReadonlyArray<ReturnType<typeof of>>) =>
	Object.fromEntries(Result.getOrThrow(releaseOrder(packages)).dependsOn);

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
		assert.deepStrictEqual(ordered([of("cli", ["core"]), of("x"), of("core"), of("y")]), ["x", "core", "cli", "y"]);
	});

	it("takes a chain from its end", () => {
		assert.deepStrictEqual(ordered([of("a", ["b"]), of("b", ["c"]), of("c")]), ["c", "b", "a"]);
	});

	it("names both packages of a circle, and not the one that only depends on it", () => {
		assert.deepStrictEqual(circle([of("app", ["a"]), of("a", ["b"]), of("free"), of("b", ["a"])]), ["a", "b"]);
	});

	it("names every package of every circle", () => {
		assert.deepStrictEqual(circle([of("a", ["b"]), of("c", ["d"]), of("b", ["a"]), of("d", ["c"])]), [
			"a",
			"c",
			"b",
			"d",
		]);
	});

	it("puts a peer first when that closes no circle", () => {
		const packages = [of("plugin", [], ["host"]), of("host")];
		assert.deepStrictEqual(ordered(packages), ["host", "plugin"]);
		assert.deepStrictEqual(edges(packages), { plugin: ["host"], host: [] });
	});

	it("drops a peer that would close a circle of dependencies", () => {
		const packages = [of("host", ["plugin"]), of("plugin", [], ["host"])];
		assert.deepStrictEqual(ordered(packages), ["plugin", "host"]);
		assert.deepStrictEqual(edges(packages), { host: ["plugin"], plugin: [] });
	});

	it("drops the same one of two peers on each other, whatever order the plan lists them in", () => {
		for (const packages of [
			[of("a", [], ["b"]), of("b", [], ["a"])],
			[of("b", [], ["a"]), of("a", [], ["b"])],
		]) {
			assert.deepStrictEqual(ordered(packages), ["b", "a"]);
			assert.deepStrictEqual(edges(packages), { a: ["b"], b: [] });
		}
	});

	it("drops a peer that would close a circle through other peers", () => {
		const packages = [of("a", [], ["b"]), of("b", [], ["c"]), of("c", [], ["a"])];
		assert.deepStrictEqual(ordered(packages), ["c", "b", "a"]);
		assert.deepStrictEqual(edges(packages), { a: ["b"], b: ["c"], c: [] });
	});

	it("takes a required peer before an optional one, so a circle costs the optional one", () => {
		for (const packages of [
			[of("a", [], [], ["b"]), of("b", [], ["a"])],
			[of("b", [], ["a"]), of("a", [], [], ["b"])],
		]) {
			assert.deepStrictEqual(ordered(packages), ["a", "b"]);
			assert.deepStrictEqual(edges(packages), { a: [], b: ["a"] });
			assert.deepStrictEqual(leftOut(packages), ["a>b"]);
		}
	});

	it("reports no peer it kept, already needed, or that is not of the release", () => {
		assert.deepStrictEqual(leftOut([of("a", ["b"], ["b", "elsewhere"]), of("b")]), []);
	});
});
