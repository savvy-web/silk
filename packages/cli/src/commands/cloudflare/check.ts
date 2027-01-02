/**
 * `savvy cloudflare check` — the check on one app's build output, for the job that holds the Cloudflare token, just
 * before it deploys.
 *
 * @remarks
 * `--root` is the directory `cf deploy --prebuilt` will run in, `--bindings` and `--hostnames` hold the environment's
 * outputs of those names (staging's for a preview), and `--prefix` must be the contract file's own. Exit 0: the
 * output may be deployed. Exit 1: it is refused, and every reason is printed. Exit 64: the command was called wrongly.
 *
 * A deploy goes on only at exit 0, so every failure of reading or checking ends as a printed refusal, never as a
 * success. The output is a build's and may be a pull request's, so text from it, from a file or from a file's name is
 * printed only quoted, each refusal on one line. It spawns nothing, makes no network call and reads no token.
 *
 * @internal
 */

import { CliExit } from "@effected/cli-kit";
import type { BuildOutput, Target } from "@savvy-web/silk-engine/cloudflare";
import {
	CloudflareContractError,
	checkOutput,
	findContractFile,
	quoted,
	readContract,
	readJson,
	readOutput,
	slug,
} from "@savvy-web/silk-engine/cloudflare";
import { Effect, Option, Path } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { Report } from "../../internal/report.js";

/** The flags of `savvy cloudflare check`, as given. */
export interface CloudflareCheckOptions {
	readonly prefix: string;
	readonly app: string;
	/** Every app's directory name, separated by commas. */
	readonly siblings: string;
	readonly environment: "production" | "staging" | "preview";
	readonly bindings: string;
	readonly hostnames: string;
	readonly root: string;
	readonly pullRequest: Option.Option<string>;
	readonly contract: Option.Option<string>;
}

const usage = (error: CliError.NonShowHelpErrors) =>
	new CliError.ShowHelp({ commandPath: ["savvy", "cloudflare", "check"], errors: [error] });

/** The error puts its own quotes round the value, so the pair `quoted` adds comes off. Any inside are codes by then. */
const invalid = (option: string, value: string, expected: string) =>
	usage(new CliError.InvalidValue({ option, value: quoted(value).replace(/^"|"$/g, ""), expected, kind: "flag" }));

/** The target the flags name, or the usage error they are. */
const targetOf = ({ environment, pullRequest }: CloudflareCheckOptions): Effect.Effect<Target, CliError.ShowHelp> => {
	if (environment !== "preview") {
		return Option.isSome(pullRequest)
			? Effect.fail(
					usage(new CliError.ValidationError({ message: "--pull-request is for --environment preview only" })),
				)
			: Effect.succeed({ environment });
	}
	if (Option.isNone(pullRequest)) return Effect.fail(usage(new CliError.MissingOption({ option: "pull-request" })));
	return /^[1-9]\d{0,6}$/.test(pullRequest.value)
		? Effect.succeed({ environment, pullRequest: Number(pullRequest.value) })
		: Effect.fail(invalid("pull-request", pullRequest.value, "a number between 1 and 9999999"));
};

/** What stopped the judging, as a refusal. A file system error can quote a file's name, which is the build's to choose. */
const stopped = (error: unknown) =>
	error instanceof CloudflareContractError
		? error.message
		: quoted(error instanceof Error ? error.message : String(error));

type Against = Omit<Parameters<typeof checkOutput>[0], "root" | "worker" | "assets">;

/**
 * What the reader and the check refuse of an output, added to `refusals` one by one: a build chooses how many there
 * are, and a call takes only so many arguments. An output that was not read is refused here, whatever the reader
 * recorded, so no refusal always means that the check ran. Exported for tests.
 */
export const refusalsOfOutput = (output: BuildOutput, against: Against, refusals: Array<string>): void => {
	for (const refusal of output.refusals) refusals.push(refusal);
	const { root, worker, assets } = output;
	if (root === undefined || worker === undefined) {
		if (output.refusals.length === 0) refusals.push("the build output could not be read");
		return;
	}
	for (const refusal of checkOutput({ ...against, root, worker, assets })) refusals.push(refusal);
};

/** Every reason to refuse the directory, added to `refusals` as it is found, so a later failure loses none. */
const judge = (
	options: CloudflareCheckOptions,
	target: Target,
	siblings: ReadonlyArray<string>,
	refusals: Array<string>,
) =>
	Effect.gen(function* () {
		const { prefix, app } = options;
		const path = yield* Path.Path;
		const file = Option.isSome(options.contract)
			? options.contract.value
			: yield* Effect.try({
					try: () => findContractFile(path.resolve(".")),
					catch: (error) =>
						error instanceof CloudflareContractError ? error : new CloudflareContractError({ message: stopped(error) }),
				});
		const contract = yield* readContract(file);
		if (contract.prefix !== prefix) {
			refusals.push(`--prefix is ${prefix}, and the contract file's prefix is ${contract.prefix}`);
		}
		// The parser's message quotes the file, which may not be the file it claims to be.
		const json = (name: "bindings" | "hostnames") =>
			readJson(options[name]).pipe(
				Effect.mapError(() => new CloudflareContractError({ message: `the ${name} file is not readable JSON` })),
			);
		const bindings = yield* json("bindings");
		const hostnames = yield* json("hostnames");
		const output = yield* readOutput(options.root);
		refusalsOfOutput(output, { contract, app, siblings, target, bindings, hostnames }, refusals);
	});

/** Check handler; exported for tests. */
export const runCloudflareCheck = (options: CloudflareCheckOptions) =>
	Effect.gen(function* () {
		const siblings = options.siblings.split(",");
		for (const [flag, names] of [
			["prefix", [options.prefix]],
			["app", [options.app]],
			["siblings", siblings],
		] as const) {
			for (const name of names) {
				if (!slug.test(name)) return yield* invalid(flag, name, "lower-case letters, digits and dashes");
			}
		}
		for (const [flag, value] of [
			["bindings", options.bindings],
			["hostnames", options.hostnames],
			["root", options.root],
			["contract", Option.getOrUndefined(options.contract)],
		] as const) {
			if (value === "") return yield* invalid(flag, value, "a path");
		}
		const target = yield* targetOf(options);

		const refusals: Array<string> = [];
		yield* judge(options, target, siblings, refusals).pipe(
			Effect.catch((error) => Effect.sync(() => void refusals.push(stopped(error)))),
			// A defect is a refusal too: nothing here may end in a stack trace.
			Effect.catchDefect((defect) => Effect.sync(() => void refusals.push(stopped(defect)))),
		);

		if (refusals.length === 0) {
			return yield* Report.print([Report.line(`${options.app}: the build output passes for ${options.environment}`)]);
		}
		// Set first, so that output which cannot be written still ends the run as a refusal.
		yield* CliExit.set(1);
		yield* Report.print([
			Report.line(`${options.app}'s build output is refused:`),
			...refusals.map((refusal) => Report.line(`  - ${refusal.replace(/[^\x20-\x7e]+/g, " ")}`)),
		]);
	});

/** Whether words hold no command's name: each is a flag, or stands where a flag's value does. */
const onlyFlags = (words: ReadonlyArray<string>) =>
	words.every((word, index) => word.startsWith("-") || words[index - 1]?.startsWith("-") === true);

/**
 * Whether a command line gives `cloudflare check` more than one argument.
 *
 * @remarks
 * Core's built-in flags act wherever they stand, where another flag's value was expected too (`--app --help`), and
 * most end the run with exit 0. A deploy reads that as a pass, so such a command line is run with none of them.
 */
export const checksAnOutput = (argv: ReadonlyArray<string>): boolean => {
	const group = argv.indexOf("cloudflare");
	const check = argv.indexOf("check", group + 1);
	return (
		group !== -1 &&
		check !== -1 &&
		onlyFlags(argv.slice(0, group)) &&
		onlyFlags(argv.slice(group + 1, check)) &&
		argv.length > check + 2
	);
};

/* v8 ignore start -- CLI registration; handler tested via runCloudflareCheck */
// Core keeps the first of a flag given twice; a check must not choose between two, so a second is a usage error.
const once = (name: string, description: string) =>
	Flag.String(name).pipe(
		Flag.withDescription(description),
		Flag.between(1, 1),
		Flag.map((values) => values.join("")),
	);

const atMostOnce = (name: string, description: string) =>
	Flag.String(name).pipe(
		Flag.withDescription(description),
		Flag.between(0, 1),
		Flag.map((values) => Option.fromUndefinedOr(values[0])),
	);

const environments = ["production", "staging", "preview"] as const;

export const checkCommand = Command.make(
	"check",
	{
		prefix: once("prefix", "What every Worker's name starts with; must be the contract file's prefix"),
		app: once("app", "The app the output was built for: its directory name under apps/"),
		siblings: once("siblings", "Every app's directory name, separated by commas"),
		environment: Flag.Literals("environment", environments).pipe(
			Flag.withDescription("What the output is to be deployed for"),
			Flag.between(1, 1),
			Flag.map((values) => values[0] as (typeof environments)[number]),
		),
		bindings: once("bindings", "A file holding the environment's bindings output; staging's for a preview"),
		hostnames: once("hostnames", "A file holding the environment's hostnames output"),
		root: once("root", "The directory cf deploy --prebuilt will run in; it must hold .cloudflare/output only"),
		pullRequest: atMostOnce("pull-request", "The pull request's number, for --environment preview"),
		contract: atMostOnce("contract", "The contract file; by default the nearest cloudflare.contract.jsonc"),
	},
	runCloudflareCheck,
).pipe(Command.withDescription("Check an app's build output against the repository's contract, before deploying it"));
/* v8 ignore stop */
