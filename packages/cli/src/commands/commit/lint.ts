/**
 * `savvy commit lint <file>` — validate a CANDIDATE commit-message file
 * against the Silk commit rules BEFORE committing.
 *
 * @remarks
 * Answers "would this message pass?" in-process, with the Worker-safe rules from
 * `@savvy-web/silk-core` (`SilkCommitRules`, built on `@effected/git/commit`), rather than
 * the advisory heuristics behind `hook pre-commit-message`. Exits non-zero when the
 * message breaks a rule and 0 when it passes; the findings are printed to stderr with
 * their rule names and line numbers.
 *
 * @internal
 */
import { Git } from "@effected/git";
import { CommitReport } from "@effected/git/commit";
import { Commitlint, SilkCommitRules } from "@savvy-web/silk-engine";
import { Effect, FileSystem } from "effect";
import { Argument, CliError, Command } from "effect/cli";
import { Report } from "../../internal/report.js";

/** The repo root via `@effected/git`, degrading to `process.cwd()`. */
const getRepoRoot: Effect.Effect<string, never, Git> = Effect.gen(function* () {
	const git = yield* Git;
	return yield* git.repoRoot(process.cwd()).pipe(Effect.catch(() => Effect.succeed(process.cwd())));
});

/**
 * Check a candidate commit-message file in-process against the Silk commit rules (`@effected/git/commit` under
 * {@link SilkCommitRules}), requiring a sign-off when the repository carries a DCO file. Nothing is spawned.
 *
 * @param root - The repository root, where the DCO file is looked for.
 * @param file - Path to the candidate commit-message file.
 *
 * @internal
 */
export const lintCommitMessageFile = (root: string, file: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const text = yield* fs.readFileString(file);
		return SilkCommitRules.lint(text, { dco: Commitlint.detectDCO(root) });
	});

/**
 * Validate a candidate commit-message file against the Silk commitlint preset.
 *
 * Surfaces commitlint's own output, then fails the effect (non-zero exit) when
 * the message is rejected so callers — the `commit-create` skill script, CI,
 * or a human — get an honest pass/fail signal before `git commit` runs.
 *
 * @param file - Path to the candidate commit-message file.
 * @returns An Effect that runs commitlint and fails on rejection.
 *
 * @internal
 */
export function runCommitLint(file: string) {
	return Effect.gen(function* () {
		const root = yield* getRepoRoot;
		const report = yield* lintCommitMessageFile(root, file).pipe(
			Effect.mapError(
				(error) => new CliError.UserError({ cause: `Could not read the commit message at ${file}: ${error.message}` }),
			),
		);

		if (report.findings.length > 0) {
			const paint = process.stderr.isTTY ? CommitReport.ansi : undefined;
			yield* Effect.sync(() => process.stderr.write(`${report.format(paint === undefined ? {} : { paint })}\n`));
		}

		if (!report.valid) {
			return yield* Effect.fail(
				new CliError.UserError({ cause: `Commit message at ${file} breaks the Silk commit rules` }),
			);
		}

		yield* Report.print([Report.ok("Commit message passes the Silk commit rules")]);
	});
}

/* v8 ignore next */
const fileArg = Argument.File("file", { mustExist: true });

/* v8 ignore next 3 -- CLI registration; handler tested via runCommitLint */
export const lintCommand = Command.make("lint", { file: fileArg }, ({ file }) => runCommitLint(file)).pipe(
	Command.withDescription("Validate a candidate commit-message file against the Silk commit rules"),
);
