/**
 * The test repositories the scenario runner may act on, and the only way a repository name reaches it.
 *
 * The test repositories share the savvy-web org with real ones, so the runner refuses every repository that is not
 * named here, whatever a scenario file says.
 */
import { Data, Effect } from "effect";

/** Every repository a scenario may name, as `owner/name` in lowercase. */
export const TEST_REPOSITORIES: ReadonlyArray<string> = [
	"savvy-web/silk-integration",
	"savvy-web/silk-scenario-single",
	"savvy-web/silk-scenario-private",
	"savvy-web/silk-scenario-failures",
];

/**
 * The test repositories the runner may also commit to on `main`, for the release scenario. Each is in
 * {@link TEST_REPOSITORIES} too.
 */
const MAIN_WRITE_REPOSITORIES: ReadonlyArray<string> = ["savvy-web/silk-scenario-single"];

/** An allowlisted test repository. */
export interface TestRepository {
	readonly owner: string;
	readonly name: string;
	readonly fullName: string;
	/** Whether the runner may commit to its `main`. */
	readonly mainWrites: boolean;
}

/** The only files the runner adds to or removes from a test repository's `main`. */
export const SCENARIO_CHANGESET = /^\.changeset\/scenario-[^/]*\.md$/;

/** A scenario named a repository that is not a test repository. */
export class RepositoryRefused extends Data.TaggedError("RepositoryRefused")<{ readonly input: string }> {
	override get message(): string {
		return `RepositoryRefused: "${this.input}" is not a test repository (allowed: ${TEST_REPOSITORIES.join(", ")})`;
	}
}

const NAME = /^[a-z0-9-]+\/[a-z0-9._-]+$/;

/** Resolves a scenario's `repo` to an allowlisted repository: exact `owner/name`, any case, nothing else. */
export const resolveTestRepository = (input: string): Effect.Effect<TestRepository, RepositoryRefused> => {
	const lower = input.toLowerCase();
	if (!NAME.test(lower) || !TEST_REPOSITORIES.includes(lower)) {
		return Effect.fail(new RepositoryRefused({ input }));
	}
	const [owner = "", name = ""] = lower.split("/");
	return Effect.succeed({ owner, name, fullName: lower, mainWrites: MAIN_WRITE_REPOSITORIES.includes(lower) });
};
