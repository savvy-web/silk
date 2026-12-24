import { ActionInput } from "@effected/github-actions";
import { classifyRegistry } from "@effected/npm";
import type { Redacted } from "effect";
import { Config, Data, Effect, Option } from "effect";
import { parseApiUrl } from "../bot/api-url.js";

/**
 * The `action.yml` input names, verbatim, as a const tuple.
 *
 * @remarks
 * Names-as-data: this tuple is what makes "the code and `action.yml` declare
 * the same inputs" a test rather than a convention. The suite parses
 * `action.yml` for real, records what {@link readInputs} actually asks the
 * config provider for, and both must equal this list.
 */
export const INPUT_NAMES = ["plan-id", "plan", "api-url", "token", "identity-registries"] as const;

/**
 * A single `action.yml` input name.
 */
export type InputName = (typeof INPUT_NAMES)[number];

/**
 * Where the plan comes from, decided once from the inputs.
 *
 * @remarks
 * `Inline` is a whole plan as JSON text, still undecoded: decoding is the
 * `PlanSource`'s job. `Remote` carries the plan id and the bot's origin as
 * `parseApiUrl` normalized it.
 */
export type PlanInput =
	| { readonly _tag: "Inline"; readonly json: string }
	| { readonly _tag: "Remote"; readonly planId: string; readonly apiUrl: string };

/**
 * The fully decoded, typed shape of all `action.yml` inputs.
 */
export interface Inputs {
	readonly plan: PlanInput;
	/** The token for the checkout and for an operation marked `githubToken`. `None` when the input is empty. Never printed. */
	readonly token: Option.Option<Redacted.Redacted<string>>;
	/**
	 * The registries a publish gives the job's identity to: each one's address, as `parseApiUrl` normalizes it, to the
	 * audience its identity token is minted for. The workflow says this and never the plan, so a plan cannot have the
	 * job's identity sent somewhere new.
	 */
	readonly identityRegistries: ReadonlyMap<string, string>;
}

/**
 * Raised when the decoded inputs fail cross-field validation.
 *
 * @remarks
 * Fail-the-job tier: a workflow that supplied unusable inputs should stop
 * before any work happens, with a typed error naming the problem. The message
 * never carries an input's value.
 */
export class InputError extends Data.TaggedError("InputError")<{
	readonly reason: "no-plan" | "two-plans" | "missing-api-url" | "bad-api-url" | "bad-identity-registries";
	readonly message: string;
}> {}

/**
 * The raw read of every input, via `ActionInput` accessors so `INPUT_`
 * mangling and empty-string-is-absent semantics stay owned by
 * `@effected/github-actions`, not reimplemented here.
 *
 * @remarks
 * `plan-id`, `plan` and `api-url` declare no default in `action.yml`, so the
 * runner publishes `""` when a workflow omits them, which reads as absent:
 * `Config.option` is what makes that `None`. The three are read `trimmed`, so
 * surrounding whitespace is no part of an id or a URL and a blank value (a
 * workflow expression that came out empty on a line of its own) is unset too.
 * `plan` is JSON, where whitespace around the document means nothing, so it is
 * trimmed for the same reason: a blank `plan` must not count as a second plan,
 * or as a plan the decoder then refuses.
 *
 * `token` defaults to a workflow expression the runner resolves, so the code
 * has nothing to mirror. It is read `trimmedRedacted`: trimmed before it is
 * wrapped, so no code here unwraps a secret to trim it, and a blank value is
 * unset like an empty one (`None`, so a plan with a `checkout` fails with the
 * no-token reason). A token with whitespace around it, as a multi-line
 * workflow expression leaves, is used trimmed.
 */
const loadInputs = Config.all({
	planId: ActionInput.trimmed("plan-id").pipe(Config.option),
	plan: ActionInput.trimmed("plan").pipe(Config.option),
	apiUrl: ActionInput.trimmed("api-url").pipe(Config.option),
	token: ActionInput.trimmedRedacted("token").pipe(Config.option),
	// Not trimmed: a refusal names the line, counted as the workflow wrote it.
	identityRegistries: ActionInput.string("identity-registries").pipe(Config.option),
});

const fail = (reason: InputError["reason"], message: string) => Effect.fail(new InputError({ reason, message }));

/** One `<registry URL> = <audience>` per line; blank lines are skipped. */
const readIdentityRegistries = (text: string) =>
	Effect.gen(function* () {
		const registries = new Map<string, string>();
		for (const [index, line] of text.split("\n").entries()) {
			if (line.trim() === "") continue;
			const refuse = (why: string) =>
				fail("bad-identity-registries", `\`identity-registries\` line ${index + 1} ${why}.`);
			const at = line.indexOf("=");
			const url = at === -1 ? undefined : parseApiUrl(line.slice(0, at).trim());
			const audience = line.slice(at + 1).trim();
			if (url === undefined || !/^\S+$/u.test(audience)) {
				return yield* refuse(
					"is not `<registry URL> = <audience>`, with an https URL with no credentials, query or fragment (plain http only for localhost, 127.0.0.1 or [::1]) and an audience with no spaces",
				);
			}
			if (classifyRegistry(url) === "npm") {
				return yield* refuse(
					"names npm's own registry, which has trusted publishing and takes no identity of this kind",
				);
			}
			if (registries.has(url)) return yield* refuse("names a registry an earlier line names");
			registries.set(url, audience);
		}
		return registries;
	});

/**
 * Decodes and validates all inputs, exactly once, at the top of `main`.
 *
 * @remarks
 * Exactly one of `plan-id` and `plan` must be set. `plan-id` needs an
 * `api-url` that `parseApiUrl` accepts; with an inline `plan` the `api-url` is
 * ignored, however it is spelled. `plan-id` is passed on as given: the
 * `PlanSource` refuses an unusable one.
 */
export const readInputs: Effect.Effect<Inputs, InputError | Config.ConfigError> = Effect.gen(function* () {
	const { planId, plan, apiUrl, token, identityRegistries: listed } = yield* loadInputs;
	const identityRegistries = yield* readIdentityRegistries(Option.getOrElse(listed, () => ""));
	if (Option.isSome(planId) && Option.isSome(plan)) {
		return yield* fail("two-plans", "Set exactly one of `plan-id` and `plan`, not both.");
	}
	if (Option.isSome(plan)) {
		return { plan: { _tag: "Inline", json: plan.value }, token, identityRegistries } satisfies Inputs;
	}
	if (Option.isNone(planId)) {
		return yield* fail("no-plan", "Set one of `plan-id` and `plan`.");
	}
	if (Option.isNone(apiUrl)) {
		return yield* fail("missing-api-url", "`api-url` is required with `plan-id`.");
	}
	const parsed = parseApiUrl(apiUrl.value);
	if (parsed === undefined) {
		return yield* fail(
			"bad-api-url",
			"`api-url` must be an https URL with no credentials, query or fragment (plain http only for localhost, 127.0.0.1 or [::1]).",
		);
	}
	return {
		plan: { _tag: "Remote", planId: planId.value, apiUrl: parsed },
		token,
		identityRegistries,
	} satisfies Inputs;
});
