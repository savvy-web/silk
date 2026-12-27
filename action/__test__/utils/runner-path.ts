import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";

/** The variable the kit finds `zstd` by. Without it a child still searches the system's default directories. */
export const runnerPath: Readonly<Record<string, string>> = { PATH: process.env.PATH ?? "" };

/** Whether this machine has `zstd`, as GitHub's runners do. */
export const hasZstd = spawnSync("zstd", ["--quiet", "--version"]).status === 0;

/** A `PATH` of one directory, made at `directory`, that holds `tar` and `gzip` and so no `zstd`. */
export const pathWithoutZstd = (directory: string): Readonly<Record<string, string>> => {
	mkdirSync(directory, { recursive: true });
	for (const tool of ["tar", "gzip"]) {
		const found = (process.env.PATH ?? "")
			.split(delimiter)
			.map((entry) => join(entry, tool))
			.find(existsSync);
		if (found === undefined) throw new Error(`this machine has no ${tool}`);
		symlinkSync(found, join(directory, tool));
	}
	return { PATH: directory };
};
