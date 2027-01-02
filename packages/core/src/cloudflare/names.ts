// What the two halves of the binding contract share: the targets, how a Worker is named in each, what an environment
// provides to an app, and the predicates every reader of it uses.

import { Schema } from "effect";

/**
 * A refusal of something the contract does not allow: a name, the contract file, or an environment's output. Its
 * message names the field.
 *
 * @public
 */
export class CloudflareContractError extends Schema.TaggedError<CloudflareContractError>()("CloudflareContractError", {
	message: Schema.String,
}) {}

/**
 * What a Worker is built and deployed for.
 *
 * @public
 */
export type Target =
	| { environment: "production" }
	| { environment: "staging" }
	/** A pull request's preview: its own Workers, on staging's bindings. */
	| { environment: "preview"; pullRequest: number }
	/** Local development: every binding exists, simulated, under a local name. */
	| { environment: "local" };

/**
 * What one environment provides to one app: that app's entry in the root module's `bindings` output.
 *
 * @public
 */
export interface Provided {
	d1: Record<string, { id: string; name: string }>;
	queues: Record<string, string>;
	/** Secrets Store secrets: the store's id and the secret's name in it. Never a value. */
	secrets: Record<string, { storeId: string; name: string }>;
	/** KV namespaces: the namespace's id. */
	kv: Record<string, { id: string }>;
	/** Rate limits: the namespace id, an integer unique in the account. The limit itself is the app's to choose. */
	rateLimits: Record<string, { namespace: string }>;
	/** R2 buckets: the bucket's name. */
	r2: Record<string, { name: string }>;
}

/**
 * What an app the environment provides nothing has.
 *
 * @internal
 */
export const noneProvided: Provided = { d1: {}, queues: {}, secrets: {}, kv: {}, rateLimits: {}, r2: {} };

/**
 * A prefix, an app's directory or a Worker: lower-case letters and digits in dash-separated runs, with no leading,
 * trailing or doubled dash.
 *
 * @internal
 */
export const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * A binding's name.
 *
 * @internal
 */
export const bindingName = /^[A-Z][A-Z0-9_]*$/;

/** An exported class's name. */
export const className = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * A value read from a file that is an object and not an array.
 *
 * @internal
 */
export const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `record[key]`, only when the record itself holds the key: never a property every object inherits.
 *
 * @internal
 */
export function own<T>(record: Record<string, T>, key: string): T | undefined {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Text for a message that came from a file. Plain names pass as they are. Anything else is quoted, with every character
 * outside letters, digits and `. _ / - [ ]` written as its code: a job's log is read by whatever runs the job, and a
 * line break, `::` or `##[` in it may be taken for a command.
 *
 * @internal
 */
export const quoted = (text: string) => quotedKeeping(text, /[A-Za-z0-9._/\-[\] ]/);

/** {@link quoted}, with the characters that are written as they are. */
export const quotedKeeping = (text: string, kept: RegExp) =>
	/^[\w.[\]-]*$/.test(text)
		? text
		: `"${[...text].map((char) => (kept.test(char) ? char : `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`)).join("")}"`;

// Keys that mean something to an object itself. One reader of a file may drop them and another keep them, so two
// readers can disagree about what the file says: they are refused wherever they appear.
const reserved = ["__proto__", "constructor", "prototype"];

/** The first reserved key anywhere in a value, with its path. */
export function reservedKey(value: unknown, path = ""): string | undefined {
	if (Array.isArray(value)) {
		for (const [index, entry] of value.entries()) {
			const found = reservedKey(entry, `${path}[${index}]`);
			if (found) return found;
		}
	} else if (isObject(value)) {
		for (const [key, entry] of Object.entries(value)) {
			const here = path ? `${path}.${key}` : key;
			if (reserved.includes(key)) return here;
			const found = reservedKey(entry, here);
			if (found) return found;
		}
	}
	return undefined;
}

/**
 * The environment whose resources a target binds: a preview runs on staging's.
 *
 * @public
 */
export function providerOf(target: Target): "production" | "staging" | "local" {
	return target.environment === "preview" ? "staging" : target.environment;
}

/**
 * Refuses a prefix, a directory or a pull request number that cannot be part of a Worker's name.
 *
 * @throws {@link CloudflareContractError}
 * @public
 */
export function checkNaming(prefix: string, app: string, target: Target): void {
	if (!slug.test(prefix))
		throw new CloudflareContractError({
			message: `the prefix ${quoted(prefix)} must be lower-case letters, digits and dashes`,
		});
	if (!slug.test(app)) {
		throw new CloudflareContractError({
			message: `apps/${quoted(app)}: an app's directory must be lower-case letters, digits and dashes`,
		});
	}
	// A directory that ends as a target's suffix would give one app the name of another's Worker in that target:
	// orders-staging in production would be orders in staging.
	for (const name of [prefix, app]) {
		if (/(?:^|-)(?:staging|local|preview|pr-\d+)$/.test(name)) {
			throw new CloudflareContractError({
				message: `${name} ends as a target's suffix does, so its Worker would take another's name`,
			});
		}
	}
	if (target.environment === "preview") {
		const { pullRequest } = target;
		if (!(Number.isInteger(pullRequest) && pullRequest >= 1 && pullRequest <= 9_999_999)) {
			throw new CloudflareContractError({
				message: `a preview needs a pull request number between 1 and 9999999, got ${pullRequest}`,
			});
		}
	}
}

/**
 * The Worker's name in a target: `<prefix>-<app>`, then `-<environment>` or `-pr-<n>` outside production. Production
 * carries the bare name. It is never a declaration's to choose.
 *
 * @throws {@link CloudflareContractError}
 * @public
 */
export function workerName(prefix: string, app: string, target: Target): string {
	const base = `${prefix}-${app}`;
	const name =
		target.environment === "production"
			? base
			: target.environment === "preview"
				? `${base}-pr-${target.pullRequest}`
				: `${base}-${target.environment}`;
	if (name.length > 63)
		throw new CloudflareContractError({
			message: `${name} is ${name.length} characters, and a Worker's name is at most 63`,
		});
	return name;
}
