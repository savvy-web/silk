import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const script = join(repoRoot, "lib", "scripts", "kit-link.sh");

interface Run {
	readonly status: number | null;
	readonly stdout: string;
	readonly output: string;
	readonly summary: string;
}

/**
 * Runs `lib/scripts/kit-link.sh` over a workspace file with this content (or over a path that does not exist), with
 * `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY` as a runner sets them, and answers what it printed and wrote.
 */
const run = (content: string | undefined, withheld?: string): Run => {
	const directory = mkdtempSync(join(tmpdir(), "kit-link-"));
	try {
		const file = join(directory, "pnpm-workspace.yaml");
		const output = join(directory, "output");
		const summary = join(directory, "summary");
		if (content !== undefined) writeFileSync(file, content);
		writeFileSync(output, "");
		writeFileSync(summary, "");
		const child = spawnSync("bash", withheld === undefined ? [script] : [script, withheld], {
			encoding: "utf8",
			env: {
				PATH: process.env.PATH ?? "",
				KIT_LINK_FILE: file,
				GITHUB_OUTPUT: output,
				GITHUB_STEP_SUMMARY: summary,
			},
		});
		return {
			status: child.status,
			stdout: child.stdout,
			output: readFileSync(output, "utf8"),
			summary: readFileSync(summary, "utf8"),
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
};

const UNLINKED = "linked=false\npackages=\n";

describe("kit-link.sh", () => {
	it("a workspace file with no overrides is not linked, and says nothing more", () => {
		const result = run('packages:\n  - .\nconfigDependencies:\n  "@effected/pnpm-plugin-effected": 0.29.10\n');
		assert.strictEqual(result.status, 0);
		assert.strictEqual(result.stdout, UNLINKED);
		assert.strictEqual(result.output, UNLINKED);
		assert.strictEqual(result.summary, "");
	});

	it("overrides that are versions or ranges are not a link", () => {
		const result = run(
			'overrides:\n  "@effected/git": 0.47.0\n  rolldown: ^1.4.0\n  "left-pad": npm:other@1.0.0\npackages:\n  - .\n',
		);
		assert.strictEqual(result.status, 0);
		assert.strictEqual(result.output, UNLINKED);
	});

	it("a file: override that leaves the repository is a link, named in the file's order", () => {
		const result = run(
			[
				"overrides:",
				'  "@effected/git": file:../../spencerbeggs/effected/packages/git/dist/prod/npm/pkg',
				"  rolldown: ^1.4.0",
				'  "@effected/glob": "file:../../spencerbeggs/effected/packages/glob/dist/prod/npm/pkg" # round 13',
				"packages:",
				"  - .",
				"",
			].join("\n"),
			"the unit suite",
		);
		assert.strictEqual(result.status, 0);
		assert.strictEqual(result.output, "linked=true\npackages=@effected/git,@effected/glob\n");
		assert.include(
			result.stdout,
			"::notice title=Kit link in place::Linked: @effected/git,@effected/glob. Withheld: the unit suite.",
		);
		assert.include(
			result.summary,
			"| `@effected/git` | `file:../../spencerbeggs/effected/packages/git/dist/prod/npm/pkg` |",
		);
		assert.include(
			result.summary,
			"| `@effected/glob` | `file:../../spencerbeggs/effected/packages/glob/dist/prod/npm/pkg` |",
		);
		assert.include(result.summary, "Withheld: the unit suite.");
		assert.notInclude(result.summary, "rolldown");
	});

	it("a link: override, an absolute path and a home path are links", () => {
		for (const value of ["link:../kit", "file:/Users/someone/kit", "link:~/kit", "file:.."]) {
			const result = run(`overrides:\n  kit: ${value}\n`);
			assert.strictEqual(result.output, "linked=true\npackages=kit\n", value);
		}
	});

	it("a file: path inside the repository is not a link: it exists on a runner too", () => {
		for (const value of ["file:./vendor/kit", "file:vendor/kit", "link:./packages/kit"]) {
			const result = run(`overrides:\n  kit: ${value}\n`);
			assert.strictEqual(result.output, UNLINKED, value);
		}
	});

	it("a file: path in another block is not a link", () => {
		const result = run(
			"patchedDependencies:\n  kit: file:../patches/kit.patch\noverrides:\n  rolldown: ^1.4.0\ncatalog:\n  kit: file:../../elsewhere\n",
		);
		assert.strictEqual(result.output, UNLINKED);
	});

	it("a commented-out link is not a link", () => {
		const result = run('overrides:\n  # "@effected/git": file:../../effected/packages/git\n  rolldown: ^1.4.0\n');
		assert.strictEqual(result.output, UNLINKED);
	});

	it("a file that does not exist fails, and answers neither way", () => {
		const result = run(undefined);
		assert.strictEqual(result.status, 2);
		assert.strictEqual(result.output, "");
		assert.include(result.stdout, "::error::kit-link:");
	});

	it("overrides written on one line fail, and answer neither way", () => {
		const result = run('overrides: { kit: "file:../kit" }\n');
		assert.strictEqual(result.status, 2);
		assert.strictEqual(result.output, "");
		assert.include(result.stdout, "is not in block form");
	});
});
