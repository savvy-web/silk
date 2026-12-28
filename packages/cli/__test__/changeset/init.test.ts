import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Git, GitCommandError } from "@effected/git";
import { MemoryFileSystem } from "@effected/memfs";
import { WorkspaceRoot } from "@effected/workspaces";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
// `vi` comes from `vitest` directly, NOT from `@effect/vitest`: vitest hoists
// `vi.mock(...)` above all imports, so a `vi` bound through the re-export is
// not yet initialized when the hoisted call runs.
import { vi } from "vitest";
import type { CheckIssue } from "../../src/commands/changeset/commands/init.js";
import {
	InitError,
	checkBaseMarkdownlint,
	checkChangesetDir,
	checkChangesetMarkdownlint,
	checkConfig,
	detectGitHubRepo,
	ensureChangesetDir,
	findMarkdownlintConfig,
	resolveWorkspaceRoot,
	runChangesetInit,
	runChangesetInitOrFail,
} from "../../src/commands/changeset/commands/init.js";
import { Capture } from "../utils/capture.js";

vi.mock("node:fs", async () => {
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	return {
		...actual,
		existsSync: vi.fn(),
		readFileSync: vi.fn(),
	};
});

afterEach(() => {
	vi.resetAllMocks();
});

// ---------------------------------------------------------------------------
// detectGitHubRepo
// ---------------------------------------------------------------------------

/** A Git stub whose `remoteUrl` yields the given outcome (the kit returns TRIMMED urls). */
const gitRemoteStub = (result: Effect.Effect<Option.Option<string>, GitCommandError>) =>
	Git.layerTest({ remoteUrl: () => result });

/** Run detectGitHubRepo against a stubbed Git service. */
const detectWith = (result: Effect.Effect<Option.Option<string>, GitCommandError>) =>
	detectGitHubRepo("/project").pipe(Effect.provide(gitRemoteStub(result)));

describe("detectGitHubRepo", () => {
	it.effect("parses HTTPS remote URL", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.some("https://github.com/savvy-web/changesets.git")))).toBe(
				"savvy-web/changesets",
			);
		}),
	);

	it.effect("parses SSH remote URL", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.some("git@github.com:savvy-web/changesets.git")))).toBe(
				"savvy-web/changesets",
			);
		}),
	);

	it.effect("parses HTTPS URL without .git suffix", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.some("https://github.com/owner/repo")))).toBe("owner/repo");
		}),
	);

	it.effect("returns null when git command fails", () =>
		Effect.gen(function* () {
			expect(
				yield* detectWith(
					Effect.fail(
						GitCommandError.make({
							kind: "failed",
							args: ["remote", "get-url", "origin"],
							cwd: "/project",
							stderr: "not a git repo",
						}),
					),
				),
			).toBeNull();
		}),
	);

	it.effect("returns null when no origin remote exists", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.none()))).toBeNull();
		}),
	);

	it.effect("returns null for non-GitHub remote", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.some("https://gitlab.com/owner/repo.git")))).toBeNull();
		}),
	);

	it.effect("keeps a dot in the repository name", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.some("https://github.com/owner/repo.js.git")))).toBe(
				"owner/repo.js",
			);
			expect(yield* detectWith(Effect.succeed(Option.some("git@github.com:owner/repo.js")))).toBe("owner/repo.js");
		}),
	);

	it.effect("returns null for a host that only ends in github.com", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.some("https://notgithub.com/owner/repo.git")))).toBeNull();
			expect(yield* detectWith(Effect.succeed(Option.some("git@evilgithub.com:owner/repo.git")))).toBeNull();
		}),
	);

	it.effect("reads the address behind a transport helper", () =>
		Effect.gen(function* () {
			expect(yield* detectWith(Effect.succeed(Option.some("https::https://github.com/owner/repo.git")))).toBe(
				"owner/repo",
			);
		}),
	);

	it.effect("returns null when github.com appears only after an @ in the path", () =>
		Effect.gen(function* () {
			expect(
				yield* detectWith(Effect.succeed(Option.some("https://other.example/path@github.com/owner/repo.git"))),
			).toBeNull();
			expect(yield* detectWith(Effect.succeed(Option.some("https://user@github.com/owner/repo.git")))).toBe(
				"owner/repo",
			);
		}),
	);
});

// ---------------------------------------------------------------------------
// resolveWorkspaceRoot
// ---------------------------------------------------------------------------
describe("resolveWorkspaceRoot", () => {
	it.effect("returns project root from WorkspaceRoot service", () =>
		Effect.gen(function* () {
			const layer = Layer.succeed(WorkspaceRoot, {
				find: () => Effect.succeed("/monorepo/root"),
			});
			const result = yield* resolveWorkspaceRoot("/monorepo/root/packages/foo").pipe(Effect.provide(layer));
			expect(result).toBe("/monorepo/root");
		}),
	);

	it.effect("falls back to cwd when WorkspaceRoot fails", () =>
		Effect.gen(function* () {
			const layer = Layer.succeed(WorkspaceRoot, {
				find: () => Effect.fail({ _tag: "WorkspaceRootNotFoundError" as const, reason: "not found" } as never),
			});
			const result = yield* resolveWorkspaceRoot("/standalone/project").pipe(Effect.provide(layer));
			expect(result).toBe("/standalone/project");
		}),
	);
});

// ---------------------------------------------------------------------------
// findMarkdownlintConfig
// ---------------------------------------------------------------------------
describe("findMarkdownlintConfig", () => {
	it("returns first matching path (lib/configs/.markdownlint-cli2.jsonc)", () => {
		vi.mocked(existsSync).mockImplementation((p) => {
			return String(p) === join("/project", "lib/configs/.markdownlint-cli2.jsonc");
		});
		expect(findMarkdownlintConfig("/project")).toBe("lib/configs/.markdownlint-cli2.jsonc");
	});

	it("falls back to lib/configs/.markdownlint-cli2.json", () => {
		vi.mocked(existsSync).mockImplementation((p) => {
			return String(p) === join("/project", "lib/configs/.markdownlint-cli2.json");
		});
		expect(findMarkdownlintConfig("/project")).toBe("lib/configs/.markdownlint-cli2.json");
	});

	it("falls back to root .markdownlint-cli2.jsonc", () => {
		vi.mocked(existsSync).mockImplementation((p) => {
			return String(p) === join("/project", ".markdownlint-cli2.jsonc");
		});
		expect(findMarkdownlintConfig("/project")).toBe(".markdownlint-cli2.jsonc");
	});

	it("falls back to root .markdownlint-cli2.json", () => {
		vi.mocked(existsSync).mockImplementation((p) => {
			return String(p) === join("/project", ".markdownlint-cli2.json");
		});
		expect(findMarkdownlintConfig("/project")).toBe(".markdownlint-cli2.json");
	});

	it("returns null when no config exists", () => {
		vi.mocked(existsSync).mockReturnValue(false);
		expect(findMarkdownlintConfig("/project")).toBeNull();
	});

	it("prefers lib/configs over root when both exist", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		expect(findMarkdownlintConfig("/project")).toBe("lib/configs/.markdownlint-cli2.jsonc");
	});
});

// ---------------------------------------------------------------------------
// InitError
// ---------------------------------------------------------------------------
describe("InitError", () => {
	it("is a tagged error with step and reason", () => {
		const error = new InitError({ step: "config.json", reason: "EACCES" });
		expect(error._tag).toBe("InitError");
		expect(error.step).toBe("config.json");
		expect(error.reason).toBe("EACCES");
		expect(error.message).toBe("Init failed at config.json: EACCES");
	});
});

// ---------------------------------------------------------------------------
// checkChangesetDir (--check mode)
// ---------------------------------------------------------------------------
describe("checkChangesetDir", () => {
	it("returns empty array when .changeset/ exists", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		expect(checkChangesetDir("/project")).toEqual([]);
	});

	it("returns issue when .changeset/ does not exist", () => {
		vi.mocked(existsSync).mockReturnValue(false);
		const issues = checkChangesetDir("/project");
		expect(issues).toHaveLength(1);
		expect(issues[0].file).toBe(".changeset/");
		expect(issues[0].message).toContain("does not exist");
	});
});

// ---------------------------------------------------------------------------
// checkConfig (--check mode)
// ---------------------------------------------------------------------------
describe("checkConfig", () => {
	const changesetDir = "/project/.changeset";

	it("returns empty array when config is correct", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: ["@savvy-web/silk/changelog", { repo: "owner/repo" }],
			}),
		);
		expect(checkConfig(changesetDir, "owner/repo")).toEqual([]);
	});

	// None of these resolves under silk 6 (nothing installs @savvy-web/changelog, and silk no longer exports
	// ./changesets/changelog), so a green check would only move the failure to `changeset version`.
	for (const legacy of [
		"@savvy-web/changelog",
		"@savvy-web/silk/changesets/changelog",
		"@savvy-web/changesets/changelog",
	]) {
		it(`reports the legacy ${legacy} formatter, naming the canonical id and savvy init`, () => {
			vi.mocked(existsSync).mockReturnValue(true);
			vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ changelog: [legacy, { repo: "owner/repo" }] }));
			const issues = checkConfig(changesetDir, "owner/repo");
			expect(issues).toHaveLength(1);
			expect(issues[0]?.message).toContain(`"${legacy}"`);
			expect(issues[0]?.message).toContain('"@savvy-web/silk/changelog"');
			expect(issues[0]?.message).toContain("savvy init");
		});
	}

	it("returns issue when config.json does not exist", () => {
		vi.mocked(existsSync).mockReturnValue(false);
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("does not exist");
	});

	it("returns issue when changelog formatter is wrong", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ changelog: "@changesets/cli/changelog" }));
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("changelog formatter");
	});

	it("returns issue when changelog formatter is correct but repo is wrong", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: ["@savvy-web/silk/changelog", { repo: "wrong/repo" }],
			}),
		);
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain('changelog repo is "wrong/repo"');
	});

	it("returns issue when changelog is tuple but repo option is missing", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: ["@savvy-web/silk/changelog", {}],
			}),
		);
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("(not set)");
	});

	it("returns issue when file cannot be parsed", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue("not json{{{");
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("could not parse");
	});

	it("returns a deprecation note when versionFiles is valid (legacy shape)", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: [
					"@savvy-web/silk/changelog",
					{
						repo: "owner/repo",
						versionFiles: [{ glob: "plugin.json", paths: ["$.version"] }],
					},
				],
			}),
		);
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("legacy top-level");
	});

	it("returns the deprecation note alongside the validation error when versionFiles is invalid", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: [
					"@savvy-web/silk/changelog",
					{
						repo: "owner/repo",
						versionFiles: [{ glob: "", paths: ["bad-path"] }],
					},
				],
			}),
		);
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues).toHaveLength(2);
		expect(issues.some((i) => i.message.includes("versionFiles config is invalid"))).toBe(true);
		expect(issues.some((i) => i.message.includes("legacy top-level"))).toBe(true);
	});

	it("skips versionFiles validation when not present", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: ["@savvy-web/silk/changelog", { repo: "owner/repo" }],
			}),
		);
		expect(checkConfig(changesetDir, "owner/repo")).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// checkBaseMarkdownlint (--check mode)
// ---------------------------------------------------------------------------
describe("checkBaseMarkdownlint", () => {
	const root = "/project";

	it("returns issue when no config file is found", () => {
		vi.mocked(existsSync).mockReturnValue(false);
		const issues = checkBaseMarkdownlint(root);
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("not found");
	});

	it("returns empty array when config is correct", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				customRules: ["@savvy-web/changesets/markdownlint"],
				config: {
					"changeset-heading-hierarchy": false,
					"changeset-required-sections": false,
					"changeset-content-structure": false,
					"changeset-uncategorized-content": false,
					"changeset-dependency-table-format": false,
				},
			}),
		);
		expect(checkBaseMarkdownlint(root)).toEqual([]);
	});

	it("accepts the @savvy-web/silk/changesets/markdownlint custom rule", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				customRules: ["@savvy-web/silk/changesets/markdownlint"],
				config: {
					"changeset-heading-hierarchy": false,
					"changeset-required-sections": false,
					"changeset-content-structure": false,
					"changeset-uncategorized-content": false,
					"changeset-dependency-table-format": false,
				},
			}),
		);
		expect(checkBaseMarkdownlint(root)).toEqual([]);
	});

	it("returns issue when customRules is missing our entry", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				customRules: ["other-plugin"],
				config: {
					"changeset-heading-hierarchy": false,
					"changeset-required-sections": false,
					"changeset-content-structure": false,
					"changeset-uncategorized-content": false,
					"changeset-dependency-table-format": false,
				},
			}),
		);
		const issues = checkBaseMarkdownlint(root);
		expect(issues.some((i: CheckIssue) => i.message.includes("customRules"))).toBe(true);
	});

	it("returns issue when config section is missing", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				customRules: ["@savvy-web/changesets/markdownlint"],
			}),
		);
		const issues = checkBaseMarkdownlint(root);
		expect(issues.some((i: CheckIssue) => i.message.includes("config section is missing"))).toBe(true);
	});

	it("returns issues for missing rule entries", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				customRules: ["@savvy-web/changesets/markdownlint"],
				config: {
					"changeset-heading-hierarchy": false,
				},
			}),
		);
		const issues = checkBaseMarkdownlint(root);
		expect(issues.some((i: CheckIssue) => i.message.includes("changeset-required-sections"))).toBe(true);
		expect(issues.some((i: CheckIssue) => i.message.includes("changeset-content-structure"))).toBe(true);
		expect(issues.some((i: CheckIssue) => i.message.includes("changeset-uncategorized-content"))).toBe(true);
		expect(issues.some((i: CheckIssue) => i.message.includes("changeset-dependency-table-format"))).toBe(true);
	});

	it("returns issue when file cannot be parsed", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue("invalid json");
		const issues = checkBaseMarkdownlint(root);
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("could not parse");
	});
});

// ---------------------------------------------------------------------------
// checkChangesetMarkdownlint (--check mode)
// ---------------------------------------------------------------------------
describe("checkChangesetMarkdownlint", () => {
	const changesetDir = "/project/.changeset";

	it("returns empty array when all rules are enabled", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				default: false,
				"changeset-heading-hierarchy": true,
				"changeset-required-sections": true,
				"changeset-content-structure": true,
				"changeset-uncategorized-content": true,
				"changeset-dependency-table-format": true,
			}),
		);
		expect(checkChangesetMarkdownlint(changesetDir)).toEqual([]);
	});

	it("returns issue when file does not exist", () => {
		vi.mocked(existsSync).mockReturnValue(false);
		const issues = checkChangesetMarkdownlint(changesetDir);
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("does not exist");
	});

	it("returns issues for rules not set to true", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				"changeset-heading-hierarchy": false,
				"changeset-required-sections": true,
				"changeset-content-structure": true,
				"changeset-uncategorized-content": true,
				"changeset-dependency-table-format": true,
			}),
		);
		const issues = checkChangesetMarkdownlint(changesetDir);
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("changeset-heading-hierarchy");
	});

	it("returns issues for all missing rules", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ default: false }));
		const issues = checkChangesetMarkdownlint(changesetDir);
		expect(issues).toHaveLength(5);
	});

	it("returns issue when file cannot be parsed", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue("broken{json");
		const issues = checkChangesetMarkdownlint(changesetDir);
		expect(issues).toHaveLength(1);
		expect(issues[0].message).toContain("could not parse");
	});
});

describe("checkConfig — legacy versionFiles detection", () => {
	const changesetDir = "/project/.changeset";

	it("reports a deprecation CheckIssue when the config still uses the legacy shape", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: [
					"@savvy-web/changesets/changelog",
					{
						repo: "owner/repo",
						versionFiles: [{ glob: "plugin.json", paths: ["$.version"], package: "@scope/foo" }],
					},
				],
			}),
		);
		const issues = checkConfig(changesetDir, "owner/repo");
		const deprecation = issues.find((i) => /legacy.*versionFiles/.test(i.message));
		expect(deprecation).toBeDefined();
		expect(deprecation?.message).toContain("packages[<name>].versionFiles");
	});

	it("does not report a deprecation issue when the config uses the new shape", () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				changelog: [
					"@savvy-web/changesets/changelog",
					{
						repo: "owner/repo",
						packages: { "@scope/foo": { versionFiles: [{ glob: "plugin.json" }] } },
					},
				],
			}),
		);
		const issues = checkConfig(changesetDir, "owner/repo");
		expect(issues.every((i) => !/legacy.*versionFiles/.test(i.message))).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// The step `savvy init` runs: what it prints for what the SDK did, and how it fails
// ---------------------------------------------------------------------------

const ROOT = "/project";

/** The step's services over an in-memory volume holding `files`, run from a GitHub checkout of `owner/repo`. */
const project = (files: Readonly<Record<string, string>>) =>
	Layer.mergeAll(
		MemoryFileSystem.layerWith({ [`${ROOT}/package.json`]: "{}\n", ...files }),
		Path.layer,
		Layer.succeed(WorkspaceRoot, { find: () => Effect.succeed(ROOT) }),
		gitRemoteStub(Effect.succeed(Option.some("https://github.com/owner/repo.git"))),
	);

const stepOptions = { force: false, quiet: false, check: false };

const init = (options: Partial<typeof stepOptions> = {}) => runChangesetInitOrFail({ ...stepOptions, ...options });

const read = (file: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${ROOT}/${file}`));

describe("ensureChangesetDir", () => {
	it.effect("creates the .changeset directory and returns its path", () =>
		Effect.gen(function* () {
			expect(yield* ensureChangesetDir(ROOT)).toBe(`${ROOT}/.changeset`);
			const fs = yield* FileSystem.FileSystem;
			expect(yield* fs.exists(`${ROOT}/.changeset`)).toBe(true);
		}).pipe(Effect.provide(project({}))),
	);

	it.effect("fails as this step when a file is in the way", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(ensureChangesetDir(ROOT));
			expect(error).toBeInstanceOf(InitError);
			expect(error.step).toBe(".changeset directory");
		}).pipe(Effect.provide(project({ [`${ROOT}/.changeset`]: "not a directory\n" }))),
	);
});

describe("runChangesetInitOrFail", () => {
	it.effect("says what it created, skipped and then found up to date", () =>
		Effect.gen(function* () {
			const first = yield* Capture.run(init());
			expect(first.stdout).toEqual([
				"✓ Ensured .changeset/ directory",
				"✓ Created .changeset/config.json",
				"✓ Warning: no markdownlint config found (checked lib/configs/.markdownlint-cli2.jsonc, lib/configs/.markdownlint-cli2.json, .markdownlint-cli2.jsonc, .markdownlint-cli2.json)",
				"✓ Created .changeset/.markdownlint.json",
				"✓ Init complete",
			]);
			expect(yield* read(".changeset/config.json")).toContain('"repo": "owner/repo"');

			const second = yield* Capture.run(init());
			expect(second.stdout).toContain("✓ .changeset/config.json is up to date");
			expect(second.stdout).toContain("✓ .changeset/.markdownlint.json is up to date");
		}).pipe(Effect.provide(project({}))),
	);

	it.effect("says what it patched, and warns about the deprecated versionFiles[] with the absolute path", () =>
		Effect.gen(function* () {
			const result = yield* Capture.main(init());
			expect(result.stdout).toContain("✓ Patched changelog in .changeset/config.json");
			expect(result.stdout).toContain("✓ Updated .markdownlint-cli2.jsonc");
			expect(result.stdout).toContain("✓ Patched rules in .changeset/.markdownlint.json");
			expect(result.stderr.join("\n")).toContain(`DEPRECATION: ${ROOT}/.changeset/config.json`);
		}).pipe(
			Effect.provide(
				project({
					[`${ROOT}/.changeset/config.json`]: JSON.stringify({
						changelog: ["@savvy-web/changelog", { versionFiles: [{ glob: "a.json", package: "a" }] }],
					}),
					[`${ROOT}/.changeset/.markdownlint.json`]: "{}\n",
					[`${ROOT}/.markdownlint-cli2.jsonc`]: "{}\n",
				}),
			),
		),
	);

	it.effect("says Overwrote under --force, for a file that was missing too", () =>
		Effect.gen(function* () {
			const result = yield* Capture.run(init({ force: true }));
			expect(result.stdout).toContain("✓ Overwrote .changeset/config.json");
			expect(result.stdout).toContain("✓ Overwrote .changeset/.markdownlint.json");
		}).pipe(Effect.provide(project({ [`${ROOT}/.changeset/config.json`]: "{}\n" }))),
	);

	it.effect("handles every file past an unreadable one, then fails naming it", () =>
		Effect.gen(function* () {
			const result = yield* Capture.main(init());
			const stderr = result.stderr.join("\n").replace(/\s+/g, " ");
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toContain("✓ Created .changeset/.markdownlint.json");
			expect(result.stdout).not.toContain("✓ Init complete");
			expect(stderr).toContain("✗ changeset init could not finish 1 step(s)");
			expect(stderr).toContain("Init failed at .changeset/config.json:");
			expect(stderr).toContain('re-run "savvy init"');
			expect(yield* read(".changeset/config.json")).toBe("{ not json");
		}).pipe(Effect.provide(project({ [`${ROOT}/.changeset/config.json`]: "{ not json" }))),
	);

	it.effect("swallows the failure when quiet", () =>
		Effect.gen(function* () {
			const result = yield* Capture.run(init({ quiet: true }));
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toEqual([]);
		}).pipe(Effect.provide(project({ [`${ROOT}/.changeset`]: "not a directory\n" }))),
	);
});

describe("runChangesetInit (continues on failure)", () => {
	it.effect("reports a failure on stderr, sets exit 1, and lets the next step run", () =>
		Effect.gen(function* () {
			let nextStepRan = false;
			const steps = runChangesetInit(stepOptions).pipe(
				Effect.andThen(
					Effect.sync(() => {
						nextStepRan = true;
					}),
				),
			);

			const result = yield* Capture.main(steps);
			const stderr = result.stderr.join("\n");

			expect(nextStepRan).toBe(true);
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toEqual([
				"✓ Ensured .changeset/ directory",
				"✓ Warning: no markdownlint config found (checked lib/configs/.markdownlint-cli2.jsonc, lib/configs/.markdownlint-cli2.json, .markdownlint-cli2.jsonc, .markdownlint-cli2.json)",
				"✓ Created .changeset/.markdownlint.json",
			]);
			expect(stderr).toContain("✗ changeset init could not finish 1 step(s)");
		}).pipe(Effect.provide(project({ [`${ROOT}/.changeset/config.json`]: "[]\n" }))),
	);
});
