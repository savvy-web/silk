/**
 * Renders a run report as markdown for a job summary.
 */
import type { LateCheck } from "./evaluate.js";
import { OVERALL_CHECK } from "./host.js";
import type { RunReport } from "./run.js";

const icon = (ok: boolean): string => (ok ? "✅" : "❌");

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
		const rows = scenario.phases.flatMap((phase) =>
			phase.expectations.map(
				(e) => `| ${phase.phase} | ${e.name} | ${e.expected} | ${e.observed ?? "(nothing)"} | ${icon(e.ok)} |`,
			),
		);
		if (rows.length > 0) {
			lines.push("| Phase | Check | Expected | Observed | |", "| --- | --- | --- | --- | --- |", ...rows, "");
		}
		for (const phase of scenario.phases) {
			if (phase.status === "pending") lines.push(`- ${phase.phase}: pending (${phase.reason ?? ""})`);
			else if (phase.reason !== undefined) lines.push(`- ${phase.phase}: ${phase.status} (${phase.reason})`);
			else if (phase.expectations.length === 0) lines.push(`- ${phase.phase}: ${phase.status}`);
			for (const late of phase.late ?? []) lines.push(`- ${phase.phase}: ${lateLine(late)}`);
		}
		if (scenario.cleanup !== undefined) {
			const { prClosed, branchDeleted, error } = scenario.cleanup;
			const done = `Cleanup: PR ${prClosed ? "closed" : "NOT closed"}, branch ${branchDeleted ? "deleted" : "NOT deleted"}`;
			lines.push(`- ${error === undefined ? done : `${done} (${error})`}`);
		}
	}
	return `${lines.join("\n")}\n`;
};
