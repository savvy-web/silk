/**
 * Judges what the bot reported for a phase against what the scenario expects. Pure: no GitHub, no clock.
 */
import type { CheckRunRef } from "@effected/github";
import type { FollowingExpectation } from "./scenario.js";

/** The phases a scenario declares. */
export type PhaseName = "checks" | "releasePr" | "publish" | "update";

/** One expectation, with what was observed. `observed` is null when nothing was. */
export interface ExpectationResult {
	readonly name: string;
	readonly expected: string;
	readonly observed: string | null;
	readonly ok: boolean;
}

/**
 * A check the bot's race held up: one still open when the settle window ended, or `Savvy Web` put back to in progress
 * after it completed.
 */
export interface LateCheck {
	readonly name: string;
	/** Seconds after Savvy Web completed: when the check was seen completed, or how long the run waited for it. */
	readonly seconds: number;
	readonly completed: boolean;
	/** The run stopped waiting for this open check before its extra time was up. */
	readonly cutShort: boolean;
}

/** The verdict on the checks of one commit. */
export interface CommitReport {
	readonly status: "pass" | "fail";
	readonly reason?: string;
	readonly expectations: ReadonlyArray<ExpectationResult>;
	readonly late?: ReadonlyArray<LateCheck>;
}

/** The verdict on the second commit of a phase, which is not run unless the first passes. */
export interface AgainReport extends Omit<CommitReport, "status"> {
	readonly status: CommitReport["status"] | "not run";
}

/** The verdict on one phase. */
export interface PhaseReport {
	readonly phase: PhaseName;
	/** `fail` when either commit failed; the second's alone when the first was superseded. */
	readonly status: "pass" | "fail" | "pending";
	/** Why the first commit failed or the phase is pending. */
	readonly reason?: string;
	/** The first commit's expectations; the second's are in `again`. */
	readonly expectations: ReadonlyArray<ExpectationResult>;
	readonly late?: ReadonlyArray<LateCheck>;
	/** The first commit was not judged: the second was pushed while these checks of it were in progress. */
	readonly superseded?: ReadonlyArray<string>;
	readonly again?: AgainReport;
}

/** What a run reports: its conclusion once completed, otherwise its status. */
export const observedOf = (run: CheckRunRef): string =>
	run.status === "completed" ? (run.conclusion ?? "completed") : run.status;

/** The newest run (highest id) of each check name. */
export const newestByName = (runs: ReadonlyArray<CheckRunRef>): Map<string, CheckRunRef> => {
	const newest = new Map<string, CheckRunRef>();
	for (const run of runs) {
		const seen = newest.get(run.name);
		if (seen === undefined || run.id > seen.id) newest.set(run.name, run);
	}
	return newest;
};

const titleText = (title: string): string => `title ${JSON.stringify(title)}`;

/** A run's output title, or null when it has none. */
const titleOf = (run: CheckRunRef): string | null => run.output?.title ?? null;

const observedTitle = (run: CheckRunRef | undefined): string | null => {
	if (run === undefined) return null;
	const title = titleOf(run);
	return title === null ? "(no title)" : titleText(title);
};

/** The Actions run id a check's details URL names, or null when it has no URL or one that names no run. */
const runIdOf = (run: CheckRunRef | undefined): string | null =>
	/\/actions\/runs\/(\d+)(?=$|[/?#])/.exec(run?.detailsUrl ?? "")?.[1] ?? null;

const observedRun = (run: CheckRunRef | undefined): string => {
	if (run === undefined) return "(no check)";
	const id = runIdOf(run);
	if (id !== null) return `run ${id}`;
	return run.detailsUrl ? `details URL ${JSON.stringify(run.detailsUrl)}` : "(no details URL)";
};

/**
 * Judges the bot's check runs on `headSha`: only runs on that commit count, the newest (highest id) per name; every
 * expected name must carry its conclusion, and any other bot run fails the phase as unexpected. A title in `titles`
 * must be exact, and one in `notTitles` is only proven absent by a completed run. A check in `sameRun` must name the
 * run its namesake in `before`, the earlier commit's checks, named; without a run id on both sides it fails.
 */
export const evaluateChecks = (
	expect: FollowingExpectation,
	headSha: string,
	runs: ReadonlyArray<CheckRunRef>,
	before: ReadonlyArray<CheckRunRef> = [],
): CommitReport => {
	const newest = newestByName(runs.filter((run) => run.headSha === headSha));
	const expectations: Array<ExpectationResult> = [];
	for (const [name, expected] of Object.entries(expect.checks)) {
		const run = newest.get(name);
		const observed = run === undefined ? null : observedOf(run);
		expectations.push({ name, expected, observed, ok: observed === expected });
	}
	for (const [name, title] of Object.entries(expect.titles ?? {})) {
		const run = newest.get(name);
		const ok = run !== undefined && titleOf(run) === title;
		expectations.push({ name, expected: titleText(title), observed: observedTitle(run), ok });
	}
	for (const [name, title] of Object.entries(expect.notTitles ?? {})) {
		const run = newest.get(name);
		const ok = run?.status === "completed" && titleOf(run) !== title;
		expectations.push({ name, expected: `title not ${JSON.stringify(title)}`, observed: observedTitle(run), ok });
	}
	const earlier = newestByName(before);
	for (const name of expect.sameRun ?? []) {
		const first = earlier.get(name);
		const run = newest.get(name);
		const wanted = runIdOf(first);
		if (wanted === null) {
			const observed = `first commit ${observedRun(first)}, second ${observedRun(run)}`;
			expectations.push({ name, expected: "the first commit's run", observed, ok: false });
		} else {
			const observed = run === undefined ? null : observedRun(run);
			expectations.push({ name, expected: `run ${wanted}`, observed, ok: runIdOf(run) === wanted });
		}
	}
	for (const [name, run] of newest) {
		if (!(name in expect.checks)) {
			expectations.push({ name, expected: "absent", observed: observedOf(run), ok: false });
		}
	}
	return { status: expectations.every((e) => e.ok) ? "pass" : "fail", expectations };
};

/**
 * Whether the only thing wrong is expected checks that are not completed yet, so that waiting longer could still pass
 * the phase. A wrong conclusion, a missing check or an unexpected one cannot be waited out.
 */
export const onlyUnfinished = (
	expect: FollowingExpectation,
	headSha: string,
	runs: ReadonlyArray<CheckRunRef>,
	before: ReadonlyArray<CheckRunRef> = [],
): boolean => {
	const newest = newestByName(runs.filter((run) => run.headSha === headSha));
	const wrong = evaluateChecks(expect, headSha, runs, before).expectations.filter((e) => !e.ok);
	return (
		wrong.length > 0 &&
		wrong.every((e) => {
			const run = newest.get(e.name);
			return e.name in expect.checks && run !== undefined && run.status !== "completed";
		})
	);
};

/** A phase the bot does not handle yet. */
export const pendingReport = (phase: PhaseName, reason: string): PhaseReport => ({
	phase,
	status: "pending",
	reason,
	expectations: [],
});
