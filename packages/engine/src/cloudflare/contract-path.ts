// Where the repository's contract file is, and how it is read: synchronously for a config, and as an effect for a
// command.

import { readFileSync } from "node:fs";
import { Walker } from "@effected/walker";
import { nodeWalkerSyncOps } from "@effected/walker/node-sync";
import type { CloudflareContract } from "@savvy-web/silk-core/cloudflare";
import { CloudflareContractError, decodeContract, quoted } from "@savvy-web/silk-core/cloudflare";
import { Effect, FileSystem, Option, Result } from "effect";

/** The name of the repository's contract file, at its root. */
export const CONTRACT_FILE = "cloudflare.contract.jsonc";

const unreadable = (file: string) =>
	new CloudflareContractError({ message: `the contract file is ${quoted(file)}, which is not a readable file` });

/**
 * The nearest contract file at or above a directory.
 *
 * @throws {@link @savvy-web/silk-core/cloudflare#CloudflareContractError} when there is none.
 *
 * @public
 */
export function findContractFile(directory: string): string {
	const { path } = nodeWalkerSyncOps;
	const found = Walker.findUpwardSync(
		Walker.ascendSync(directory, { path }),
		(each) => [path.join(each, CONTRACT_FILE)],
		nodeWalkerSyncOps,
	);
	if (Option.isNone(found)) {
		throw new CloudflareContractError({ message: `no ${CONTRACT_FILE} at or above ${quoted(directory)}` });
	}
	return found.value;
}

/**
 * Read and decode a contract file, synchronously.
 *
 * @throws {@link @savvy-web/silk-core/cloudflare#CloudflareContractError}
 */
export function readContractSync(file: string): CloudflareContract {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		throw unreadable(file);
	}
	return Result.getOrThrow(decodeContract(text));
}

/**
 * Read and decode a contract file.
 *
 * @public
 */
export const readContract = Effect.fn("Cloudflare.readContract")(function* (file: string) {
	const fs = yield* FileSystem.FileSystem;
	const text = yield* fs.readFileString(file).pipe(Effect.mapError(() => unreadable(file)));
	return yield* Effect.fromResult(decodeContract(text));
});
