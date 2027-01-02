// The check on a build output, run by the job that holds the Cloudflare token, before it deploys.
//
// An app declares itself in apps/<name>/cloudflare.config.ts, which is code: for a preview it is a pull request's
// code. A job with no credentials evaluates it and writes the build output (`cf build`): a bundle, and a
// worker.config.json that is plain data. This reads that data and refuses anything the caller did not grant:
//
//   - a Worker's name other than the contract's prefix, the app's directory and the target's suffix;
//   - a binding to a resource (a database, a queue or a Secrets Store secret) the environment's `bindings` output does
//     not provide to this app under that name;
//   - a hostname other than the one the environment's `hostnames` output gives this app;
//   - a service binding to anything but a sibling's Worker in the same target, or a Worker the repository's contract
//     file lists for this app and binding, through the entrypoint it lists; and to an isolated app's Worker from any
//     other app;
//   - a Durable Object class moved between Workers, in either direction;
//   - a KV namespace, a rate-limit namespace or an R2 bucket the environment does not provide to this app under that
//     name;
//   - a queue consumer in a preview: a queue has one consumer, and it is staging's; or a dead-letter queue the
//     environment does not provide to this app;
//   - a cron schedule in a preview, whose crons would fire against staging's data;
//   - observability settings beyond on/off and a sampling rate: a log or trace destination ships them elsewhere;
//   - a preview without exactly its one route (staging's hostname with the pull request in place of `staging`), or any
//     route outside a preview;
//   - an isolated app or an external entry in the contract file that names no app here;
//   - any field, binding kind or export kind not written here.
//
// Nothing is copied through and nothing here is the build's to decide. What is not listed is refused, so a field
// Cloudflare adds later is refused until someone decides what it may hold.

import type { CloudflareContract } from "./contract-file.js";
import { externalWorker } from "./contract-file.js";
import type { Target } from "./names.js";
import {
	CloudflareContractError,
	bindingName,
	checkNaming,
	className,
	isObject,
	noneProvided,
	own,
	providerOf,
	quoted,
	reservedKey,
	workerName,
} from "./names.js";
import { addressOf, parseBindings } from "./outputs.js";

/**
 * A build output, and everything it is checked against.
 *
 * @public
 */
export interface CheckInput {
	/** The repository's contract file, from the checked-out commit and never from a build. Its prefix names Workers. */
	contract: CloudflareContract;
	/** The app the output was built for: its directory name under apps/. */
	app: string;
	/** Every app's directory name. */
	siblings: ReadonlyArray<string>;
	/** production, staging or a preview. A local build is never deployed, so it is refused. */
	target: Target;
	/** The environment's `bindings` output as parsed JSON. Staging's for a preview. */
	bindings: unknown;
	/** The environment's `hostnames` output as parsed JSON: app directory to the hostname its Worker answers on. */
	hostnames: unknown;
	/** `.cloudflare/output/v1/config.json` as parsed JSON. */
	root: unknown;
	/** `.cloudflare/output/v1/workers/default/worker.config.json` as parsed JSON. */
	worker: unknown;
	/** Whether the output holds a static assets directory, which the caller has walked. */
	assets: boolean;
}

const date = /^\d{4}-\d{2}-\d{2}$/;
const flag = /^[a-z0-9_]+$/;
/** An assets basePath: an absolute path of plain characters. */
const assetRoute = /^\/[A-Za-z0-9._~/-]{0,255}$/;
/** A runWorkerFirst rule: an absolute route, optionally negated, with `*` wildcards. */
const assetRule = /^!?\/[A-Za-z0-9._~/*-]{0,255}$/;
// A module's path inside the bundle: no leading slash, no backslash, no `.` or `..` segment.
const modulePath = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9_@.\-/]+$/;
const moduleTypes = ["esm", "cjs", "wasm", "text", "data", "json", "sourcemap"];
// A cron: five fields of digits, letters (month and day names), `*`, `,`, `/` and `-`, separated by single spaces.
const cron = /^[0-9A-Za-z*,/-]+(?: [0-9A-Za-z*,/-]+){4}$/;
const maxSchedules = 10;
const maxText = 5120;
// A queue consumer's settings: each an integer within Cloudflare's limits.
const consumerSettings: Record<string, [number, number]> = {
	maxBatchSize: [1, 100],
	maxBatchTimeout: [0, 60],
	maxRetries: [0, 100],
	retryDelay: [0, 43_200],
	maxConcurrency: [1, 250],
};

const integerIn = (value: unknown, [low, high]: [number, number]) =>
	typeof value === "number" && Number.isInteger(value) && value >= low && value <= high;

/** Whether an object holds exactly the keys listed, optional ones aside. */
function shaped(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
	if (!isObject(value)) return false;
	const keys = Object.keys(value);
	return required.every((key) => keys.includes(key)) && keys.every((key) => [...required, ...optional].includes(key));
}

/** Whether an object holds exactly the fields expected, each with its value. Nothing matches when nothing is expected. */
const matches = (value: unknown, expected: Record<string, string> | undefined) =>
	expected !== undefined &&
	shaped(value, Object.keys(expected)) &&
	Object.entries(expected).every(([key, wanted]) => value[key] === wanted);

/** A Durable Object class this Worker creates, by the export that declares it. */
const creates = (value: unknown) =>
	shaped(value, ["type", "storage"], ["state"]) &&
	value.type === "durable-object" &&
	(value.state ?? "created") === "created" &&
	["sqlite", "legacy-kv"].includes(value.storage as string);

const renames = (value: unknown): value is Record<string, unknown> =>
	shaped(value, ["type", "state", "renamedTo"]) && value.state === "renamed";

/**
 * Check one app's build output. Returns its refusals, each one line: `[]` passes.
 *
 * What the check works from is settled first: the target, the names (the prefix, the app's and its siblings', a pull
 * request number, and the length of each Worker's name), the `bindings` and `hostnames` outputs and a preview's route.
 * The first of these that cannot be used is returned alone, and the build output is not read. Past them, every refusal
 * of the output and of the contract file's names is returned. A refusal is never thrown.
 *
 * @public
 */
export function checkOutput(input: CheckInput): ReadonlyArray<string> {
	try {
		return refusalsOf(input);
	} catch (error) {
		// Only a refusal: anything else is a bug, and passing it off as a verdict would hide it.
		if (error instanceof CloudflareContractError) return [error.message];
		throw error;
	}
}

function refusalsOf({
	contract,
	app,
	siblings,
	target,
	bindings,
	hostnames,
	root,
	worker,
	assets,
}: CheckInput): ReadonlyArray<string> {
	if (target.environment === "local") return ["a local build is never deployed, so it is never checked"];
	const { prefix, isolated } = contract;
	checkNaming(prefix, app, target);
	// The sibling list is trusted, but a name that ends as a target's suffix would map onto another target's Worker.
	for (const sibling of siblings) checkNaming(prefix, sibling, target);
	const provided = own(parseBindings(bindings), app) ?? noneProvided;
	const { hostname, route } = addressOf(hostnames, app, target);
	const name = workerName(prefix, app, target);
	// An isolated sibling is no other app's to bind: a named entrypoint on it could forward its rights to a Worker
	// that does not hold them.
	const siblingNames = siblings
		.filter((sibling) => sibling !== app && !isolated.includes(sibling))
		.map((sibling) => workerName(prefix, sibling, target));
	const mode = target.environment;
	const source = `tofu/${providerOf(target)}`;

	const refusals: string[] = [];
	// Every refusal is one line: text from the output is quoted, so it cannot start a line of its own in a job's log.
	const refuse = (file: string, field: string, reason: string) =>
		void refusals.push(`${file}: ${quoted(field)} ${reason}`.replace(/[^\x20-\x7e]+/g, " "));

	// A mistyped name in the contract file would isolate nothing, or grant nothing, without saying so.
	const unknown = (other: string) => other !== app && !siblings.includes(other);
	const contractFile = "cloudflare.contract.jsonc";
	for (const [index, other] of isolated.entries()) {
		if (unknown(other)) refuse(contractFile, `isolated[${index}]`, `names ${quoted(other)}, which is not an app here`);
	}
	for (const [index, { app: other }] of contract.external.entries()) {
		if (unknown(other))
			refuse(contractFile, `external[${index}].app`, `names ${quoted(other)}, which is not an app here`);
	}

	// The build's own record of what it was built for.
	const record = "config.json";
	if (!isObject(root)) {
		refuse(record, "config.json", "must be an object");
	} else {
		for (const key of Object.keys(root)) {
			if (key === "settings") refuse(record, key, "holds account settings, which a build may not set");
			else if (!["producer", "buildContext"].includes(key)) refuse(record, key, "is not a field this contract has");
		}
		// The deploy prints the producer in its own messages, so it is held to plain text here.
		const producer = root.producer;
		const plain = (value: unknown) => typeof value === "string" && /^[\w.@/-]{1,64}$/.test(value);
		if (
			producer !== undefined &&
			!(shaped(producer, ["name", "version"]) && plain(producer.name) && plain(producer.version))
		) {
			refuse(record, "producer", "must be the name and version of the tool that built the output");
		}
		const context = root.buildContext;
		if (!shaped(context, ["isPreview"], ["mode"])) {
			refuse(record, "buildContext", "must hold isPreview and mode");
		} else {
			if (context.mode !== mode)
				refuse(record, "buildContext.mode", `must be ${mode}: the output was built for another mode`);
			// Cloudflare's own Previews are not what a preview is here: ours is a Worker named for its pull request.
			if (context.isPreview !== false) refuse(record, "buildContext.isPreview", "must be false");
		}
	}

	const file = "worker.config.json";
	if (!isObject(worker)) {
		refuse(file, "worker.config.json", "must be an object");
		return refusals;
	}
	for (const [from, value] of [
		[record, root],
		[file, worker],
	] as const) {
		const key = reservedKey(value);
		if (key) refuse(from, key, "is a key two readers of this file can disagree about");
	}
	const allowed = [
		"name",
		"compatibilityDate",
		"compatibilityFlags",
		"workersDev",
		"previewUrls",
		"domains",
		"triggers",
		"env",
		"exports",
		"manifest",
		"observability",
		"assets",
	];
	for (const key of Object.keys(worker)) {
		if (!allowed.includes(key)) refuse(file, key, "is not a field this contract has");
	}

	if (worker.name !== name) refuse(file, "name", `must be ${name}`);

	// Static assets: how they are served, never where they come from. They exist only when the output holds them.
	if (worker.assets !== undefined) {
		const options = worker.assets;
		const ok =
			assets &&
			shaped(options, [], ["htmlHandling", "notFoundHandling", "basePath", "runWorkerFirst"]) &&
			(options.htmlHandling === undefined ||
				["auto-trailing-slash", "drop-trailing-slash", "force-trailing-slash", "none"].includes(
					options.htmlHandling as string,
				)) &&
			(options.notFoundHandling === undefined ||
				["none", "single-page-application", "404-page"].includes(options.notFoundHandling as string)) &&
			(options.basePath === undefined || (typeof options.basePath === "string" && assetRoute.test(options.basePath))) &&
			(options.runWorkerFirst === undefined ||
				typeof options.runWorkerFirst === "boolean" ||
				(Array.isArray(options.runWorkerFirst) &&
					options.runWorkerFirst.length <= 100 &&
					options.runWorkerFirst.every((rule) => typeof rule === "string" && assetRule.test(rule))));
		if (!ok) {
			refuse(
				file,
				"assets",
				"must be htmlHandling, notFoundHandling, basePath or runWorkerFirst, for assets this output holds",
			);
		}
	}
	// A Worker answers only on hostnames the environment gives it. Left out, Cloudflare's default is a public
	// workers.dev address, so both are stated and both are off.
	for (const key of ["workersDev", "previewUrls"]) {
		if (worker[key] !== false) refuse(file, key, "must be false: a Worker here has no workers.dev address");
	}
	// The one hostname the environment gives this app, as a plain name: the form with switches can also serve
	// Cloudflare's own Previews on its subdomains.
	const domains = worker.domains ?? [];
	const wanted = hostname ? [hostname] : [];
	if (!Array.isArray(domains) || domains.length !== wanted.length || domains.some((d, i) => d !== wanted[i])) {
		refuse(
			file,
			"domains",
			hostname
				? `must be exactly ${hostname}, the hostname ${source} gives ${app}`
				: `must be empty: ${app} has no hostname here`,
		);
	}
	// Observability: on or off and a sampling rate. Logs and traces may name destinations, which send them elsewhere.
	if (worker.observability !== undefined) {
		const observability = worker.observability;
		const ok =
			shaped(observability, [], ["enabled", "headSamplingRate"]) &&
			(observability.enabled === undefined || typeof observability.enabled === "boolean") &&
			(observability.headSamplingRate === undefined ||
				(typeof observability.headSamplingRate === "number" &&
					observability.headSamplingRate >= 0 &&
					observability.headSamplingRate <= 1));
		if (!ok) refuse(file, "observability", "may hold only enabled and headSamplingRate, from 0 to 1");
	}
	if (typeof worker.compatibilityDate !== "string" || !date.test(worker.compatibilityDate)) {
		refuse(file, "compatibilityDate", "must be a date");
	}
	const flags = worker.compatibilityFlags ?? [];
	if (!Array.isArray(flags) || !flags.every((entry) => typeof entry === "string" && flag.test(entry))) {
		refuse(file, "compatibilityFlags", "must be a list of compatibility flags");
	}

	// Exports: Durable Object classes that stay in this Worker. One created here, deleted, or renamed to another
	// class of this Worker.
	const exported = worker.exports ?? {};
	const created: string[] = [];
	if (!isObject(exported)) {
		refuse(file, "exports", "must be an object");
	} else {
		for (const [key, value] of Object.entries(exported)) {
			const field = `exports.${key}`;
			if (!className.test(key)) refuse(file, field, "is not a class name");
			else if (creates(value)) created.push(key);
			else if (
				!matches(value, { type: "durable-object", state: "deleted" }) &&
				!(renames(value) && value.type === "durable-object")
			) {
				refuse(file, field, "must be a Durable Object class this Worker creates, deletes or renames");
			}
		}
		for (const [key, value] of Object.entries(exported)) {
			// Once every created class is known, and whatever the export's type is.
			if (renames(value) && !created.includes(value.renamedTo as string)) {
				refuse(file, `exports.${key}`, "must be renamed to a class this Worker creates");
			}
		}
	}

	// Bindings: only what the environment provides to this app, the app's own classes and its siblings.
	const env = worker.env ?? {};
	let assetBindings = 0;
	if (!isObject(env)) {
		refuse(file, "env", "must be an object");
	} else {
		for (const [binding, value] of Object.entries(env)) {
			const field = `env.${binding}`;
			if (!bindingName.test(binding)) {
				refuse(file, field, "is not a binding name: capital letters, digits and underscores");
				continue;
			}
			const type = isObject(value) ? value.type : undefined;
			/** Refuses the binding unless it is exactly what the environment provides under this name. */
			const provides = (what: string, expected: Record<string, string> | undefined) => {
				if (!matches(value, expected)) {
					refuse(file, field, `must be the ${what} ${source} provides to ${app} as ${binding}`);
				}
			};
			if (type === "d1") {
				const database = own(provided.d1, binding);
				provides("database", database && { type, id: database.id, name: database.name });
			} else if (type === "queue") {
				const queue = own(provided.queues, binding);
				provides("queue", queue === undefined ? undefined : { type, name: queue });
			} else if (type === "secrets-store-secret") {
				const secret = own(provided.secrets, binding);
				provides("secret", secret && { type, storeId: secret.storeId, secretName: secret.name });
			} else if (type === "kv") {
				const namespace = own(provided.kv, binding);
				provides("kv namespace", namespace && { type, id: namespace.id });
			} else if (type === "r2") {
				const bucket = own(provided.r2, binding);
				provides("r2 bucket", bucket && { type, name: bucket.name });
			} else if (type === "rate-limit") {
				const limit = own(provided.rateLimits, binding);
				const simple = isObject(value) ? value.simple : undefined;
				const ok =
					shaped(value, ["type", "namespace", "simple"]) &&
					limit !== undefined &&
					value.namespace === limit.namespace &&
					shaped(simple, ["limit", "period"]) &&
					integerIn(simple.limit, [1, 1_000_000]) &&
					(simple.period === 10 || simple.period === 60);
				if (!ok) {
					refuse(
						file,
						field,
						`must be the rate limit ${source} provides to ${app} as ${binding}, with a limit from 1 to 1000000 per 10 or 60 seconds`,
					);
				}
			} else if (type === "text") {
				if (!(shaped(value, ["type", "value"]) && typeof value.value === "string" && value.value.length <= maxText)) {
					refuse(file, field, `must be a text value of at most ${maxText} characters`);
				}
			} else if (type === "worker") {
				const exportName = isObject(value) ? value.exportName : undefined;
				const shape =
					shaped(value, ["type", "worker"], ["exportName"]) &&
					typeof value.worker === "string" &&
					(exportName === undefined || (typeof exportName === "string" && className.test(exportName)));
				const bound = shape ? String(value.worker) : "";
				// A sibling's any entrypoint; another repository's Worker only as the contract file lists it for this app
				// and binding, where an entry with no entrypoint is the default export alone.
				const external = externalWorker(contract, app, binding, target);
				const allowed =
					siblingNames.includes(bound) ||
					(external !== undefined && bound === external.worker && exportName === external.exportName);
				if (!(shape && allowed)) {
					refuse(
						file,
						field,
						"must bind a sibling app's Worker in the same target, or a Worker cloudflare.contract.jsonc lists for this app and binding, with no props",
					);
				}
			} else if (type === "assets") {
				// The one binding to the Worker's own static assets, which the output must hold.
				assetBindings++;
				if (!shaped(value, ["type"]) || !assets || assetBindings > 1) {
					refuse(file, field, "must be the one binding to static assets this output holds, and pass it nothing");
				}
			} else if (type === "durable-object") {
				const ok =
					shaped(value, ["type", "worker", "exportName"]) &&
					value.worker === name &&
					typeof value.exportName === "string" &&
					created.includes(value.exportName);
				if (!ok) refuse(file, field, "must bind a Durable Object class this Worker creates");
			} else {
				refuse(file, field, "is a kind of binding this contract does not have");
			}
		}
	}

	// Triggers. A preview has exactly its route and nothing else: it never consumes a queue, whose one consumer is
	// staging's. Anywhere else, a trigger consumes a queue the environment provides to this app.
	const triggers = worker.triggers ?? [];
	if (!Array.isArray(triggers)) {
		refuse(file, "triggers", "must be a list: a trigger this contract has is a queue consumer or a preview's route");
	} else if (target.environment === "preview") {
		const wanted = route && { type: "fetch", pattern: route.pattern, zone: route.zone };
		const same = triggers.length === (wanted ? 1 : 0) && triggers.every((trigger) => matches(trigger, wanted));
		if (!same) {
			refuse(
				file,
				"triggers",
				route
					? `must be exactly the route ${route.pattern} on ${route.zone}: a preview answers there and never consumes a queue or runs a schedule`
					: `must be empty: staging gives ${app} no hostname, so its preview has no route, and a preview never consumes a queue or runs a schedule`,
			);
		}
	} else {
		const queues = Object.values(provided.queues);
		const schedules = triggers.filter((trigger) => isObject(trigger) && trigger.type === "scheduled").length;
		if (schedules > maxSchedules) refuse(file, "triggers", `may hold at most ${maxSchedules} schedules`);
		triggers.forEach((trigger, index) => {
			const field = `triggers[${index}]`;
			if (isObject(trigger) && trigger.type === "scheduled") {
				const ok =
					shaped(trigger, ["type", "schedule"]) && typeof trigger.schedule === "string" && cron.test(trigger.schedule);
				if (!ok) refuse(file, field, "must be a schedule of five cron fields");
				return;
			}
			const settings = Object.keys(consumerSettings);
			const ok =
				shaped(trigger, ["type", "name"], ["deadLetterQueue", ...settings]) &&
				trigger.type === "queue" &&
				typeof trigger.name === "string" &&
				queues.includes(trigger.name) &&
				(trigger.deadLetterQueue === undefined ||
					(typeof trigger.deadLetterQueue === "string" &&
						queues.includes(trigger.deadLetterQueue) &&
						trigger.deadLetterQueue !== trigger.name)) &&
				settings.every(
					(key) => trigger[key] === undefined || integerIn(trigger[key], consumerSettings[key] as [number, number]),
				);
			if (!ok) {
				refuse(
					file,
					field,
					`must be a schedule, or a queue trigger on a queue ${source} provides to ${app}, with a dead-letter queue it provides too and settings within Cloudflare's limits`,
				);
			}
		});
	}

	// The manifest: everything the Worker runs is in the bundle directory and is listed. An output with no manifest
	// runs no code: it serves its static assets and binds nothing else.
	const manifest = worker.manifest;
	const assetsOnly =
		manifest === undefined &&
		assets &&
		worker.exports === undefined &&
		isObject(env) &&
		Object.values(env).every((value) => isObject(value) && value.type === "assets");
	if (assetsOnly) {
		// Nothing to check: there is no code.
	} else if (
		!shaped(manifest, ["type", "mainModule", "modules"]) ||
		(manifest.type !== "complete" && manifest.type !== "partial") ||
		!isObject(manifest.modules) ||
		typeof manifest.mainModule !== "string" ||
		!modulePath.test(manifest.mainModule)
	) {
		refuse(file, "manifest", "must be a complete or partial manifest whose main module is a path inside the bundle");
	} else {
		const modules = manifest.modules;
		const listsMain = own(modules, manifest.mainModule) !== undefined;
		// A complete manifest lists every module, its main one included; a partial one leaves the rest, and its main
		// module, to the bundle's files, which the caller checks one by one.
		if (manifest.type === "complete" && !listsMain) {
			refuse(file, "manifest.mainModule", "must be one of the manifest's modules");
		}
		if (manifest.type === "partial" && listsMain) {
			refuse(file, "manifest.mainModule", "must not be listed in a partial manifest");
		}
		for (const [path, module] of Object.entries(modules)) {
			if (!modulePath.test(path)) refuse(file, `manifest.modules.${path}`, "must be a path inside the bundle");
			else if (!(shaped(module, ["type"]) && typeof module.type === "string" && moduleTypes.includes(module.type))) {
				refuse(file, `manifest.modules.${path}`, "must be a kind of module this contract has");
			}
		}
	}

	return refusals;
}
