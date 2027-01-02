// The repository's own list, `cloudflare.contract.jsonc`: its prefix, the other repositories' Workers its apps may
// bind, and the apps no sibling may bind. It is data, so a job that holds a token runs nothing to read it.

import { Jsonc } from "@effected/jsonc";
import { Effect, Result, Schema, SchemaIssue } from "effect";
import type { Target } from "./names.js";
import {
	CloudflareContractError,
	bindingName,
	className,
	isObject,
	quoted,
	quotedKeeping,
	reservedKey,
	slug,
} from "./names.js";

const Slug = Schema.String.check(Schema.isPattern(slug, { message: "must be lower-case letters, digits and dashes" }));

const Worker = Schema.Struct({
	worker: Slug.check(Schema.isMaxLength(63, { message: "is a Worker's name, which is at most 63 characters" })),
	/** Left out, the Worker's default export. */
	entrypoint: Schema.optionalKey(
		Schema.String.check(Schema.isPattern(className, { message: "must be an exported class's name" })),
	),
});

const External = Schema.Struct({
	app: Slug,
	binding: Schema.String.check(Schema.isPattern(bindingName, { message: "is not a binding name" })),
	production: Worker,
	staging: Worker,
	/** A preview, and a local build, then get staging's Worker and entrypoint. Left out, they get none. */
	preview: Schema.optionalKey(Schema.Literal("staging")),
});

const Externals = Schema.Array(External).check(
	Schema.makeFilter((entries) => {
		const seen = new Set<string>();
		for (const { app, binding } of entries) {
			// Neither name can hold a space.
			const pair = `${app} ${binding}`;
			if (seen.has(pair)) return `lists ${quoted(binding)} for ${quoted(app)} more than once`;
			seen.add(pair);
		}
		return undefined;
	}),
);

const none = Effect.succeed([]);

/**
 * A repository's `cloudflare.contract.jsonc`.
 *
 * @public
 */
export class CloudflareContract extends Schema.Class<CloudflareContract>("CloudflareContract")({
	/** What every Worker's name starts with. */
	prefix: Slug,
	/** The other repositories' Workers an app here may bind, by app and binding name. */
	external: Externals.pipe(Schema.withDecodingDefaultKey(none), Schema.withConstructorDefault(none)),
	/** The apps here that no other app may bind. */
	isolated: Schema.Array(Slug).pipe(Schema.withDecodingDefaultKey(none), Schema.withConstructorDefault(none)),
}) {}

const decode = Schema.decodeUnknownResult(CloudflareContract, { onExcessProperty: "error" });
const format = SchemaIssue.makeFormatterStandardSchemaV1({
	leafHook: (issue) =>
		issue._tag === "UnexpectedKey" ? "is not a field of the contract" : SchemaIssue.defaultLeafHook(issue),
});

/** Printable ASCII, but for a quote, `\`, `%`, and the `:` and `#` that start a command in a job's log. */
const readable = /^(?!["#%:\\])[ -~]$/u;

const refused = (field: string, reason: string) =>
	new CloudflareContractError({ message: `the contract file: ${quotedKeeping(field, readable)}: ${reason}` });

const fieldOf = (path: ReadonlyArray<unknown>): string =>
	path.reduce<string>(
		(field, key) => (typeof key === "number" ? `${field}[${key}]` : field ? `${field}.${String(key)}` : String(key)),
		"",
	) || "contract";

/**
 * Read the contract file's text, which is JSONC. A field the contract does not have is refused, but for a `$schema` at
 * the top, which is for editors and is ignored.
 *
 * @public
 */
export function decodeContract(text: string): Result.Result<CloudflareContract, CloudflareContractError> {
	const parsed = Jsonc.parseResult(text);
	if (Result.isFailure(parsed)) {
		return Result.fail(refused("contract", "is not valid JSONC"));
	}
	const key = reservedKey(parsed.success);
	if (key !== undefined) return Result.fail(refused(key, "is a key no file here may hold"));
	let file: unknown = parsed.success;
	if (isObject(file) && Object.hasOwn(file, "$schema")) {
		const { $schema, ...fields } = file;
		if (typeof $schema !== "string") return Result.fail(refused("$schema", "must be a string"));
		file = fields;
	}
	return Result.mapError(decode(file), (error) => {
		// A failed decode always holds an issue.
		const [issue] = format(error.issue).issues;
		return refused(fieldOf(issue?.path ?? []), issue?.message ?? error.message);
	});
}

const entryFor = (contract: CloudflareContract, app: string, binding: string) =>
	contract.external.find((entry) => entry.app === app && entry.binding === binding);

/**
 * Whether the contract lists a binding for an app, whatever a target then gets.
 *
 * @public
 */
export function isListed(contract: CloudflareContract, app: string, binding: string): boolean {
	return entryFor(contract, app, binding) !== undefined;
}

/**
 * The other repository's Worker, and its entrypoint, that an app may bind under a binding name in a target, or
 * `undefined` when it may bind none there. No `exportName` means the default export.
 *
 * @public
 */
export function externalWorker(
	contract: CloudflareContract,
	app: string,
	binding: string,
	target: Target,
): { worker: string; exportName?: string } | undefined {
	const entry = entryFor(contract, app, binding);
	if (!entry) return undefined;
	const deployed = target.environment === "production" || target.environment === "staging";
	const named = deployed ? entry[target.environment] : entry.preview && entry[entry.preview];
	return named && { worker: named.worker, ...(named.entrypoint ? { exportName: named.entrypoint } : {}) };
}
