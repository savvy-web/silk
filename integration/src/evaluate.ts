/**
 * Judges what the bot reported for a phase against what the scenario expects. Pure: no GitHub, no clock.
 */
import type { CheckRunRef } from "@effected/github";
import type { Expectation } from "./scenario.js";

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

/** The verdict on one phase. */
export interface PhaseReport {
	readonly phase: PhaseName;
	readonly status: "pass" | "fail" | "pending";
	readonly reason?: string;
	readonly expectations: ReadonlyArray<ExpectationResult>;
	readonly late?: ReadonlyArray<LateCheck>;
}

/** What a run reports: its conclusion once completed, otherwise its status. */
const observedOf = (run: CheckRunRef): string =>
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

/**
 * Judges the bot's check runs on `headSha`: only runs on that commit count, the newest (highest id) per name; every
 * expected name must carry its conclusion, and any other bot run fails the phase as unexpected.
 */
export const evaluateChecks = (expect: Expectation, headSha: string, runs: ReadonlyArray<CheckRunRef>): PhaseReport => {
	const newest = newestByName(runs.filter((run) => run.headSha === headSha));
	const expectations: Array<ExpectationResult> = [];
	for (const [name, expected] of Object.entries(expect.checks)) {
		const run = newest.get(name);
		const observed = run === undefined ? null : observedOf(run);
		expectations.push({ name, expected, observed, ok: observed === expected });
	}
	for (const [name, run] of newest) {
		if (!(name in expect.checks)) {
			expectations.push({ name, expected: "absent", observed: observedOf(run), ok: false });
		}
	}
	return { phase: "checks", status: expectations.every((e) => e.ok) ? "pass" : "fail", expectations };
};

/**
 * Whether the only thing wrong is expected checks that are not completed yet, so that waiting longer could still pass
 * the phase. A wrong conclusion, a missing check or an unexpected one cannot be waited out.
 */
export const onlyUnfinished = (expect: Expectation, headSha: string, runs: ReadonlyArray<CheckRunRef>): boolean => {
	const newest = newestByName(runs.filter((run) => run.headSha === headSha));
	const wrong = evaluateChecks(expect, headSha, runs).expectations.filter((e) => !e.ok);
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
