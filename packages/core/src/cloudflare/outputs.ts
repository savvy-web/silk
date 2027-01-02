// The shapes of an environment's `bindings` and `hostnames` outputs, each checked whole before anything reads it.

import type { Provided, Target } from "./names.js";
import { CloudflareContractError, bindingName, isObject, own, quoted, slug } from "./names.js";

const resourceName = /^[a-z0-9][a-z0-9_-]*$/;
/** The id of a Secrets Store or a KV namespace. */
const hexId = /^[0-9a-f]{32}$/;
// 3 to 63 lower-case letters, digits and dashes, with no dash at either end.
const bucketName = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
// 1 to 2147483647, written without a leading zero.
const namespaceId =
	/^(?:[1-9]\d{0,8}|1\d{9}|20\d{8}|21[0-3]\d{7}|214[0-6]\d{6}|2147[0-3]\d{5}|21474[0-7]\d{4}|214748[0-2]\d{3}|2147483[0-5]\d{2}|21474836[0-3]\d|214748364[0-7])$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const hostname = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Where a preview answers: a route on staging's hostname for the app, with the pull request in place of `staging`
 * (staging.example.com becomes pr-12.example.com, staging-console.example.com becomes pr-12-console.example.com).
 * A preview takes a route, never a custom domain: the zone's wildcard record already points every such name at
 * Cloudflare, and a route is removed with nothing else left behind.
 *
 * @throws {@link CloudflareContractError}
 */
export function previewRoute(staging: string, pullRequest: number): { pattern: string; zone: string } {
	const match = /^staging(-[a-z0-9-]+)?\.(.+)$/.exec(staging);
	if (!match) {
		throw new CloudflareContractError({
			message: `staging's hostname ${quoted(staging)} is not staging.<zone> or staging-<label>.<zone>, so no preview's can be made from it`,
		});
	}
	const label = `pr-${pullRequest}${match[1] ?? ""}`;
	if (label.length > 63)
		throw new CloudflareContractError({
			message: `${label} is ${label.length} characters, and a DNS label is at most 63`,
		});
	return { pattern: `${label}.${match[2]}/*`, zone: match[2] as string };
}

/**
 * An environment's `hostnames` output, checked whole: app directory to the hostname its Worker answers on.
 *
 * @throws {@link CloudflareContractError}
 */
export function parseHostnames(hostnames: unknown): Record<string, string> {
	const fail = (field: string, reason: string): never => {
		throw new CloudflareContractError({ message: `the hostnames output: ${quoted(field)} ${reason}` });
	};
	if (!isObject(hostnames)) return fail("hostnames", "must be an object keyed by app");
	const all: Record<string, string> = {};
	for (const [name, value] of Object.entries(hostnames)) {
		if (!slug.test(name)) fail(`hostnames.${name}`, "is not an app's directory name");
		if (typeof value !== "string" || !hostname.test(value)) fail(`hostnames.${name}`, "must be a hostname");
		all[name] = value as string;
	}
	return all;
}

/**
 * Where an app's Worker answers in a target, from the environment's `hostnames` output: on the hostname it gives the
 * app, or for a preview through a route made from staging's. Staging's hostname itself is staging's alone. Neither when
 * the environment gives the app no hostname.
 *
 * @throws {@link CloudflareContractError}
 * @public
 */
export function addressOf(
	hostnames: unknown,
	app: string,
	target: Target,
): { hostname: string | undefined; route: { pattern: string; zone: string } | undefined } {
	const named = own(parseHostnames(hostnames), app);
	if (target.environment !== "preview") return { hostname: named, route: undefined };
	return { hostname: undefined, route: named ? previewRoute(named, target.pullRequest) : undefined };
}

/**
 * An environment's `bindings` output, checked whole: a wrong shape anywhere fails, so it never reads as a binding
 * and never as an app that was provided nothing.
 *
 * @throws {@link CloudflareContractError}
 * @public
 */
export function parseBindings(bindings: unknown): Record<string, Provided> {
	const fail = (field: string, reason: string): never => {
		throw new CloudflareContractError({ message: `the bindings output: ${quoted(field)} ${reason}` });
	};
	const keys = (value: unknown, field: string, allowed: string[]): Record<string, unknown> => {
		if (!isObject(value)) return fail(field, "must be an object");
		for (const key of Object.keys(value)) {
			if (!allowed.includes(key)) fail(`${field}.${key}`, "is not a field this contract has");
		}
		return value;
	};
	const byBinding = <T>(value: unknown, field: string, item: (value: unknown, field: string) => T) => {
		const result: Record<string, T> = {};
		if (value === undefined) return result;
		if (!isObject(value)) return fail(field, "must be an object");
		for (const [binding, entry] of Object.entries(value)) {
			if (!bindingName.test(binding)) fail(`${field}.${binding}`, "is not a binding name");
			result[binding] = item(entry, `${field}.${binding}`);
		}
		return result;
	};
	const text = (value: unknown, field: string, pattern: RegExp, what: string): string =>
		typeof value === "string" && pattern.test(value) ? value : fail(field, `must be ${what}`);

	if (!isObject(bindings)) return fail("bindings", "must be an object keyed by app");
	const all: Record<string, Provided> = {};
	for (const [name, entry] of Object.entries(bindings)) {
		if (!slug.test(name)) fail(`bindings.${name}`, "is not an app's directory name");
		const kinds = keys(entry, `bindings.${name}`, ["d1", "queues", "secrets", "kv", "rate_limits", "r2"]);
		all[name] = {
			d1: byBinding(kinds.d1, `bindings.${name}.d1`, (value, field) => {
				const database = keys(value, field, ["id", "name"]);
				return {
					id: text(database.id, `${field}.id`, uuid, "a database id"),
					name: text(database.name, `${field}.name`, resourceName, "a database name"),
				};
			}),
			queues: byBinding(kinds.queues, `bindings.${name}.queues`, (value, field) =>
				text(value, field, resourceName, "a queue name"),
			),
			secrets: byBinding(kinds.secrets, `bindings.${name}.secrets`, (value, field) => {
				const secret = keys(value, field, ["store_id", "name"]);
				return {
					storeId: text(secret.store_id, `${field}.store_id`, hexId, "a Secrets Store id"),
					name: text(
						secret.name,
						`${field}.name`,
						bindingName,
						"a secret's name: capital letters, digits and underscores",
					),
				};
			}),
			kv: byBinding(kinds.kv, `bindings.${name}.kv`, (value, field) => {
				const namespace = keys(value, field, ["id"]);
				return { id: text(namespace.id, `${field}.id`, hexId, "a KV namespace id") };
			}),
			rateLimits: byBinding(kinds.rate_limits, `bindings.${name}.rate_limits`, (value, field) => {
				const limit = keys(value, field, ["namespace_id"]);
				return {
					namespace: text(
						limit.namespace_id,
						`${field}.namespace_id`,
						namespaceId,
						"a rate-limit namespace id: an integer from 1 to 2147483647",
					),
				};
			}),
			r2: byBinding(kinds.r2, `bindings.${name}.r2`, (value, field) => {
				const bucket = keys(value, field, ["name"]);
				return { name: text(bucket.name, `${field}.name`, bucketName, "an R2 bucket name") };
			}),
		};
	}
	return all;
}
