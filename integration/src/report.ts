/**
 * Renders a run report as markdown for a job summary.
 */
import type { AgainReport, LateCheck, PhaseReport } from "./evaluate.js";
import { OVERALL_CHECK } from "./host.js";
import type { RunReport } from "./run.js";

const icon = (ok: boolean): string => (ok ? "✅" : "❌");

/** A check's title is the bot's text: keep a pipe in it from splitting the table row. */
const cell = (text: string): string => text.replaceAll("|", "\\|");

const lateLine = ({ name, seconds, completed, cutShort }: LateCheck): string => {
	// Savvy Web is only ever late by being reopened: the other times are measured from when it first completed.
	if (name === OVERALL_CHECK) {
		const outcome = completed ? "completed again" : "still not completed";
		return `${name} was reopened after completing, ${outcome} ${seconds}s after it first completed`;
	}
	const outcome = completed ? "completed" : "still not completed";
	const early = cutShort ? ", when the run stopped waiting before its extra time was up" : "";
	return `${name} needed extra time, ${outcome} ${seconds}s after Savvy Web${early}`;
};

/** The run as markdown: one table row per expectation; pending phases, late checks and cleanup as lines. */
export const renderMarkdown = (report: RunReport): string => {
	const lines: Array<string> = [
		`# Silk scenarios: run ${report.runId}`,
		"",
		`${report.scenarios.length} scenarios, ${report.failed} failed, ${report.pending} pending`,
	];
	for (const scenario of report.scenarios) {
		lines.push("", `## ${scenario.scenario} (${scenario.repo})`, "");
		// A phase's second commit is shown as a part of its own, so its results cannot be read as the first's.
		const parts = scenario.phases.flatMap(
			(phase): Array<{ label: string; part: PhaseReport | AgainReport }> => [
				{ label: phase.phase, part: phase },
				...(phase.again === undefined ? [] : [{ label: `${phase.phase} (again)`, part: phase.again }]),
			],
		);
		const rows = parts.flatMap(({ label, part }) =>
			part.expectations.map(
				(e) => `| ${label} | ${e.name} | ${cell(e.expected)} | ${cell(e.observed ?? "(nothing)")} | ${icon(e.ok)} |`,
			),
		);
		if (rows.length > 0) {
			lines.push("| Phase | Check | Expected | Observed | |", "| --- | --- | --- | --- | --- |", ...rows, "");
		}
		for (const { label, part } of parts) {
			if (part.status === "pending") lines.push(`- ${label}: pending (${part.reason ?? ""})`);
			else if (part.reason !== undefined) lines.push(`- ${label}: ${part.status} (${part.reason})`);
			else if ("superseded" in part) {
				const ran = part.superseded?.join(", ");
				lines.push(`- ${label}: the first commit was not judged: the second was pushed while ${ran} ran`);
			} else if (part.expectations.length === 0) lines.push(`- ${label}: ${part.status}`);
			for (const late of part.late ?? []) lines.push(`- ${label}: ${lateLine(late)}`);
		}
		if (scenario.cleanup !== undefined) {
			const { prClosed, branchDeleted, error } = scenario.cleanup;
			const done = `Cleanup: PR ${prClosed ? "closed" : "NOT closed"}, branch ${branchDeleted ? "deleted" : "NOT deleted"}`;
			lines.push(`- ${error === undefined ? done : `${done} (${error})`}`);
		}
		if (scenario.main !== undefined) {
			const { changesetsRemoved, releaseOpen, error } = scenario.main;
			const main = `main ${changesetsRemoved ? "free" : "NOT free"} of scenario changesets`;
			const release = releaseOpen ? "a release pull request is STILL open" : "no release pull request open";
			const done = `Cleanup: ${main}, ${release}`;
			lines.push(`- ${error === undefined ? done : `${done} (${error})`}`);
		}
	}
	return `${lines.join("\n")}\n`;
};
