import { Data } from "effect";

/**
 * The .repos/config.json manifest is missing, unreadable, or invalid.
 * @public
 */
export class ReposConfigError extends Data.TaggedError("ReposConfigError")<{
	readonly path: string;
	readonly reason: string;
	readonly kind: "missing" | "invalid";
}> {
	get message(): string {
		return `repos manifest ${this.kind} at ${this.path}: ${this.reason}`;
	}
}

/**
 * A git submodule operation failed.
 * @public
 */
export class GitSubmoduleError extends Data.TaggedError("GitSubmoduleError")<{
	readonly command: string;
	readonly cwd: string;
	readonly reason: string;
}> {
	get message(): string {
		return `git command failed in ${this.cwd}: ${this.command}\n${this.reason}`;
	}
}

/**
 * The named repo is not present in the manifest.
 * @public
 */
export class RepoNotFoundError extends Data.TaggedError("RepoNotFoundError")<{ readonly name: string }> {
	get message(): string {
		return `no vendored repo named "${this.name}" in the manifest`;
	}
}

/**
 * The note id does not exist on the named repo.
 * @public
 */
export class NoteNotFoundError extends Data.TaggedError("NoteNotFoundError")<{
	readonly name: string;
	readonly id: string;
}> {
	get message(): string {
		return `no note "${this.id}" on vendored repo "${this.name}"`;
	}
}

/**
 * A permissions (lockdown) operation on a vendored repo failed.
 * @public
 */
export class ReposLockdownError extends Data.TaggedError("ReposLockdownError")<{
	readonly path: string;
	readonly reason: string;
}> {
	get message(): string {
		return `repos lockdown failed at ${this.path}: ${this.reason}`;
	}
}
