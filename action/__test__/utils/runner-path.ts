import { spawnSync } from "node:child_process";

/** The variable the kit finds `zstd` by: a test environment without it is a runner that has none, and packs with gzip. */
export const runnerPath: Readonly<Record<string, string>> = { PATH: process.env.PATH ?? "" };

/** Whether this machine has `zstd`, as GitHub's runners do. */
export const hasZstd = spawnSync("zstd", ["--quiet", "--version"]).status === 0;
