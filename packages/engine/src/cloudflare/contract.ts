// What an app's cloudflare.config.ts uses to take its name and its resources from the contract, so no config holds a
// resource id or decides its own Worker's name.
//
//   const app = contract({ app: "orders", mode: ctx.mode });
//   defineWorker({ name: app.name, env: { DB: app.d1("DB", { required: false }) ?? false } })
//
// An app binds what the environment provides: a D1 database (`d1`), a queue (`queue`), a Secrets Store secret
// (`secret`; the binding holds the store's id and the secret's name, never its value), a KV namespace, a rate limit or
// an R2 bucket.
//
// The build decides nothing the deploy relies on: the job that holds the token checks the build output against the
// same contract and refuses a name or a resource that differs.
//
// The mode is `cf build --mode <mode>`: production, staging or preview. No mode is local development. A deployed
// mode reads the environment's `bindings` output from the file APP_BINDINGS names (staging's for a preview), and a
// preview reads its pull request's number from APP_PULL_REQUEST. Every deployed mode also reads the environment's
// `hostnames` output from the file APP_HOSTNAMES names (staging's for a preview, whose route is made from it).
//
// All of it is synchronous: a config is evaluated as ordinary code, outside any Effect runtime.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Target } from "@savvy-web/silk-core/cloudflare";
import {
	addressOf,
	checkNaming,
	externalWorker,
	isListed,
	noneProvided,
	own,
	parseBindings,
	providerOf,
	quoted,
	workerName,
} from "@savvy-web/silk-core/cloudflare";
import { hostDirectory, hostEnvironment } from "../host/environment.js";
import { findContractFile, readContractSync } from "./contract-path.js";

/**
 * What {@link contract} is asked for.
 *
 * @public
 */
export interface ContractInput {
	/** The app's directory name under apps/. */
	app: string;
	/** `ctx.mode` from the config's context. */
	mode: string | undefined;
	/** Where APP_BINDINGS, APP_HOSTNAMES and APP_PULL_REQUEST are read from. The process's environment by default. */
	environment?: Record<string, string | undefined>;
	/** The contract file. By default the nearest `cloudflare.contract.jsonc` at or above the working directory. */
	file?: string;
}

/**
 * One app's name and resources in one target.
 *
 * @remarks
 * Each lookup gives what the environment provides under a binding name, or `undefined` when it provides nothing. With
 * `required: true` that is an error instead, so the answer is never `undefined`. Locally every binding exists,
 * simulated, under a local name.
 *
 * @public
 */
export interface Contract {
	target: Target;
	/** This app's Worker name in the target. */
	name: string;
	/** A sibling app's Worker name in the same target, for a service binding. */
	sibling(app: string): string;
	/**
	 * Another repository's Worker, and its entrypoint, that this app may bind under a binding name, or `undefined` when
	 * the target gets none. No `exportName` means the default export. A binding the contract file does not list for the
	 * app is an error.
	 */
	external(binding: string): { worker: string; exportName?: string } | undefined;
	/** A D1 database. */
	d1(binding: string, need: { required: true }): { id?: string; name: string };
	d1(binding: string, need: { required: boolean }): { id?: string; name: string } | undefined;
	/** A queue's name. */
	queue(binding: string, need: { required: true }): string;
	queue(binding: string, need: { required: boolean }): string | undefined;
	/** A Secrets Store secret: the store's id and the secret's name in it. */
	secret(binding: string, need: { required: true }): { storeId: string; secretName: string };
	secret(binding: string, need: { required: boolean }): { storeId: string; secretName: string } | undefined;
	/** A KV namespace. */
	kv(binding: string, need: { required: true }): { id: string };
	kv(binding: string, need: { required: boolean }): { id: string } | undefined;
	/** A rate-limit namespace. The app passes its own limit and period to `bindings.rateLimit`. */
	rateLimit(binding: string, need: { required: true }): { namespace: string };
	rateLimit(binding: string, need: { required: boolean }): { namespace: string } | undefined;
	/** An R2 bucket. */
	r2(binding: string, need: { required: true }): { name: string };
	r2(binding: string, need: { required: boolean }): { name: string } | undefined;
	/** The hostname the environment gives this app, for the Worker's `domains`. None locally or for a preview. */
	hostname: string | undefined;
	/**
	 * A preview's route, for `triggers.fetch`: staging's hostname with the pull request in place of `staging`. None for
	 * any other target, or when staging gives the app no hostname.
	 */
	route: { pattern: string; zone: string } | undefined;
	/** Whether this target may consume a queue. A preview may not: a queue has one consumer, and it is staging's. */
	consumes: boolean;
	/** Whether this target runs cron schedules. A preview does not: its crons would fire against staging's data. */
	schedules: boolean;
}

interface Lookup<A> {
	(binding: string, need: { required: true }): A;
	(binding: string, need: { required: boolean }): A | undefined;
}

/** A stable id for a simulated database, in the form of a database id, made from its name. */
export function localDatabaseId(name: string): string {
	const hex = createHash("sha256").update(name).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A stable id for a simulated Secrets Store, in the form of a store id (32 hex characters), made from a local name. */
export function localStoreId(name: string): string {
	return createHash("sha256").update(name).digest("hex").slice(0, 32);
}

/** A stable namespace id for a simulated rate limit: a positive integer, made from a local name. */
function localNamespace(name: string): string {
	return String(Number.parseInt(localStoreId(name).slice(0, 7), 16) + 1);
}

function targetOf(mode: string | undefined, environment: Record<string, string | undefined>): Target {
	switch (mode) {
		case undefined:
			return { environment: "local" };
		case "production":
		case "staging":
			return { environment: mode };
		case "preview": {
			const number = environment.APP_PULL_REQUEST ?? "";
			if (!/^[1-9]\d{0,6}$/.test(number))
				throw new Error("mode preview needs APP_PULL_REQUEST, the pull request's number");
			return { environment: "preview", pullRequest: Number(number) };
		}
		default:
			throw new Error(
				`the mode must be production, staging or preview, or absent for local development: got ${JSON.stringify(mode)}`,
			);
	}
}

/** One of the environment's outputs, as parsed JSON, from the file a variable names. */
function outputFrom(
	environment: Record<string, string | undefined>,
	variable: "APP_BINDINGS" | "APP_HOSTNAMES",
	mode: string | undefined,
	holds: string,
): unknown {
	const file = environment[variable];
	if (!file) throw new Error(`mode ${mode} needs ${variable}, a file holding the ${holds}`);
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		throw new Error(`${variable} names ${file}, which is not a readable JSON file`);
	}
}

/**
 * The name and resources an app's config takes from the repository's contract file and the environment's outputs.
 *
 * @throws An `Error` with a readable message when the mode, a name, the contract file or an output cannot be used.
 *
 * @public
 */
export function contract({ app, mode, environment = hostEnvironment(), file }: ContractInput): Contract {
	const target = targetOf(mode, environment);
	const path = file ?? findContractFile(hostDirectory());
	const listed = readContractSync(path);
	const { prefix } = listed;
	checkNaming(prefix, app, target);
	const local = target.environment === "local";
	const source = providerOf(target);

	let provided = noneProvided;
	let address: Pick<Contract, "hostname" | "route"> = { hostname: undefined, route: undefined };
	if (!local) {
		const bindings = outputFrom(environment, "APP_BINDINGS", mode, `bindings output of tofu/${source}`);
		provided = own(parseBindings(bindings), app) ?? noneProvided;
		const hostnames = outputFrom(environment, "APP_HOSTNAMES", mode, `hostnames output of tofu/${source}`);
		address = addressOf(hostnames, app, target);
	}

	const where = target.environment === "preview" ? "preview (on staging's bindings)" : source;
	const localName = (binding: string) => `${prefix}-${app}-${binding.toLowerCase().replaceAll("_", "-")}-local`;

	/** One kind of binding: simulated under its local name locally, and otherwise what the environment provides. */
	const lookup = <A>(kind: string, simulated: (name: string) => A, find: (binding: string) => A | undefined) =>
		((binding: string, { required }: { required: boolean }) => {
			if (local) return simulated(localName(binding));
			const found = find(binding);
			if (found === undefined && required) {
				throw new Error(
					`${app} cannot deploy to ${where}: ${source} does not provide the required binding ${binding} (${kind}). ` +
						`Declare it in tofu/${source}, or mark it optional in apps/${app}/cloudflare.config.ts.`,
				);
			}
			return found;
		}) as Lookup<A>;

	return {
		target,
		name: workerName(prefix, app, target),
		sibling: (other) => {
			checkNaming(prefix, other, target);
			return workerName(prefix, other, target);
		},
		external: (binding) => {
			if (!isListed(listed, app, binding)) {
				throw new Error(`${path} lists no Worker for ${app} to bind as ${quoted(binding)}`);
			}
			return externalWorker(listed, app, binding, target);
		},
		// The local id is made from the local name, so it is the same on every run and the same one
		// `cf d1 migrations apply --local` is given.
		d1: lookup<{ id?: string; name: string }>(
			"d1",
			(name) => ({ id: localDatabaseId(name), name }),
			(binding) => own(provided.d1, binding),
		),
		queue: lookup(
			"queues",
			(name) => name,
			(binding) => own(provided.queues, binding),
		),
		// A simulated secret's name is its local name in capitals, as a Secrets Store names a secret.
		secret: lookup(
			"secrets",
			(name) => ({ storeId: localStoreId(name), secretName: name.toUpperCase().replaceAll("-", "_") }),
			(binding) => {
				const secret = own(provided.secrets, binding);
				return secret && { storeId: secret.storeId, secretName: secret.name };
			},
		),
		kv: lookup(
			"kv",
			(name) => ({ id: localStoreId(name) }),
			(binding) => own(provided.kv, binding),
		),
		// Two simulated limits that shared a namespace would share a count.
		rateLimit: lookup(
			"rate_limits",
			(name) => ({ namespace: localNamespace(name) }),
			(binding) => own(provided.rateLimits, binding),
		),
		r2: lookup(
			"r2",
			(name) => ({ name }),
			(binding) => own(provided.r2, binding),
		),
		...address,
		consumes: target.environment !== "preview",
		schedules: target.environment !== "preview",
	};
}
