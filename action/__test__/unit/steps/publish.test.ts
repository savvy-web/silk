import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Result } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import {
	AUDIENCE,
	IDENTITY_TOKEN,
	JOB_TOKEN,
	NPMJS,
	OTHER,
	PNPR,
	SIGNED,
	arrange,
	integrityOf,
	key,
	line,
	release,
	run,
	tarball,
	turn,
} from "../../utils/publishing.js";

const one = () => release([{ name: "okfit" }]);
const FILE = "okfit-1.0.0.a.tgz";
const OURS = integrityOf(tarball("okfit", "1.0.0"));
const CONFLICT =
	"npm error code E403\nnpm error 403 You cannot publish over the previously published versions: 1.0.0.\n";
const NPM_TEXT = "npm error code E-distinctive-9a2f";

describe("one package on one registry", () => {
	it.effect("publishes what the registry does not have, naming no tag, so npm keeps latest from moving back", () =>
		Effect.gen(function* () {
			const done = yield* run(one());
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit published"]);
			assert.strictEqual(done.npm.length, 1);
			const [npm] = done.npm;
			assert.strictEqual(npm?.command, "npm");
			assert.strictEqual(npm?.argv[0], "publish");
			assert.match(npm?.argv[1] ?? "", new RegExp(`/${FILE.replaceAll(".", "\\.")}$`, "u"));
			assert.deepStrictEqual(npm?.argv.slice(2), [
				"--registry",
				`${NPMJS}/`,
				"--access",
				"public",
				"--provenance",
				"--loglevel=silly",
			]);
			assert.strictEqual(npm?.userconfig, "");
			assert.match(npm?.cwd ?? "", /silk-npm-.*\/cwd$/u);
			assert.strictEqual(npm?.env.PATH, "/tools/npm/bin:/tools/node/bin:/usr/bin");
			assert.deepStrictEqual(
				done.events.map((event) => event.type === "package-finished" && line(event.outcome)),
				["okfit published"],
			);
		}),
	);

	it.effect("turns provenance off for a target that says so, and passes the access it says", () =>
		Effect.gen(function* () {
			const done = yield* run(release([{ name: "okfit", targets: [{ provenance: false, access: "restricted" }] }]));
			const argv = done.npm[0]?.argv ?? [];
			assert.isFalse(argv.includes("--provenance"));
			assert.isTrue(argv.includes("--provenance=false"));
			assert.strictEqual(argv[argv.indexOf("--access") + 1], "restricted");
		}),
	);

	it.effect("writes the test's npmrc as npm's user configuration", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { npmrc: "//127.0.0.1/:_authToken=x\n" });
			assert.strictEqual(done.npm[0]?.userconfig, "//127.0.0.1/:_authToken=x\n");
		}),
	);

	it.effect("does nothing for the version with our digest", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { registry: { [key("okfit")]: { integrity: OURS } } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit present"]);
			assert.strictEqual(done.npm.length, 0);
		}),
	);

	it.effect("fails the version with another digest, or none, and never publishes over it", () =>
		Effect.gen(function* () {
			for (const entry of [{ integrity: integrityOf("theirs") }, {}]) {
				const done = yield* run(one(), { registry: { [key("okfit")]: entry } });
				assert.deepStrictEqual(done.outcomes.map(line), ["okfit failed digest-differs"]);
				assert.strictEqual(done.npm.length, 0);
			}
		}),
	);

	it.effect("tries an unreadable registry again, then fails without publishing", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { unreadable: [key("okfit")] });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit failed registry-unreadable"]);
			assert.strictEqual(done.reads.length, 3);
			assert.strictEqual(done.npm.length, 0);
		}),
	);

	it.effect("calls it present when npm's answer was lost and the registry shows our digest", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { npm: { [FILE]: { stderr: "npm error code ECONNRESET\n", lands: "same" } } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit present"]);
		}),
	);

	it.effect("is refused when npm fails and the registry has nothing", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { npm: { [FILE]: { stderr: `${NPM_TEXT}\n` } } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit failed refused"]);
			assert.strictEqual(done.npm.length, 1);
		}),
	);

	it.effect("waits for a version refused as already published, and compares it", () =>
		Effect.gen(function* () {
			for (const [lands, expected] of [
				["same", "okfit present"],
				["other", "okfit failed digest-differs"],
			] as const) {
				const done = yield* run(one(), { npm: { [FILE]: { stderr: CONFLICT, lands, after: 180_000 } } });
				assert.deepStrictEqual(done.outcomes.map(line), [expected]);
				// The clock is the test's, so the second case starts where the first ended.
				const waited = (done.reads.at(-1)?.at ?? 0) - (done.reads[0]?.at ?? 0);
				assert.isAtLeast(waited, 180_000);
				assert.isBelow(waited, 200_000);
			}
		}),
	);

	it.effect("gives up on a version refused as already published that never shows, after 5 minutes", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { npm: { [FILE]: { stderr: CONFLICT } } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit failed not-visible"]);
			assert.isAtLeast(done.reads.at(-1)?.at ?? 0, 300_000);
			assert.isBelow(done.reads.at(-1)?.at ?? 0, 320_000);
		}),
	);

	it.effect("takes a registry's 409 for a version that already exists as already published", () =>
		Effect.gen(function* () {
			const exists =
				"npm error code E409\nnpm error 409 Conflict - PUT https://registry.example.test/okfit - version already exists\n";
			for (const stderr of [exists, "npm error code E409\n", "npm error publish failed: version already exists\n"]) {
				const done = yield* run(one(), { npm: { [FILE]: { stderr, lands: "same", after: 60_000 } } });
				assert.deepStrictEqual(done.outcomes.map(line), ["okfit present"], stderr);
			}
		}),
	);

	it.effect("is refused at once when npm will not move latest to a lower version", () =>
		Effect.gen(function* () {
			// npm's own words (`lib/commands/publish.js`, 11).
			const stderr =
				'npm error Cannot implicitly apply the "latest" tag because previously published version 2.0.0 is higher than the new version 1.0.0. You must specify a tag using --tag.\n';
			const done = yield* run(one(), { npm: { [FILE]: { stderr } } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit failed refused"]);
			assert.strictEqual(done.reads.length, 2);
			assert.isBelow(done.reads.at(-1)?.at ?? 0, 5_000);
		}),
	);

	it.effect("shares one 5-minute wait among the versions refused as already published, then reads once", () =>
		Effect.gen(function* () {
			const done = yield* run(release([{ name: "a" }, { name: "b" }, { name: "c" }]), {
				npm: {
					"a-1.0.0.a.tgz": { stderr: CONFLICT },
					"b-1.0.0.a.tgz": { stderr: CONFLICT },
					"c-1.0.0.a.tgz": { stderr: CONFLICT, lands: "same" },
				},
			});
			assert.deepStrictEqual(done.outcomes.map(line), ["a failed not-visible", "b failed not-visible", "c present"]);
			assert.isBelow(done.reads.at(-1)?.at ?? 0, 320_000);
			// Before npm, after it, and the one that decides.
			assert.strictEqual(done.reads.filter((read) => read.key === key("b")).length, 3);
		}),
	);

	it.effect("lets slow reads stretch the wait for accepted versions by no more than one read", () =>
		Effect.gen(function* () {
			const nothing = { lands: "nothing" } as const;
			const done = yield* run(release([{ name: "a" }, { name: "b" }, { name: "c" }]), {
				npm: { "a-1.0.0.a.tgz": nothing, "b-1.0.0.a.tgz": nothing, "c-1.0.0.a.tgz": nothing },
				slow: { runs: 3, ms: 25_000 },
			});
			assert.deepStrictEqual(done.outcomes.map(line), ["a accepted", "b accepted", "c accepted"]);
			// The wait starts when the last publish has been read once, at 25 s.
			assert.isBelow(done.reads.at(-1)?.at ?? 0, 325_000);
		}),
	);

	it.effect("calls a version npm took and does not show yet accepted, and published when it shows", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { npm: { [FILE]: { after: 60_000 } } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit published"]);
			assert.deepStrictEqual(
				done.events.map((event) => event.type === "package-finished" && event.outcome.conclusion),
				["accepted", "published"],
			);
		}),
	);

	it.effect("leaves it accepted when it does not show in 5 minutes", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { npm: { [FILE]: { lands: "nothing" } } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit accepted"]);
			assert.strictEqual(done.events.length, 1);
			assert.isAtLeast(done.reads.at(-1)?.at ?? 0, 300_000);
			assert.isBelow(done.reads.at(-1)?.at ?? 0, 320_000);
		}),
	);

	it.effect("waits 5 minutes in all for the accepted ones, not 5 each", () =>
		Effect.gen(function* () {
			const done = yield* run(release([{ name: "a" }, { name: "b" }]), {
				npm: { "a-1.0.0.a.tgz": { lands: "nothing" }, "b-1.0.0.a.tgz": { lands: "nothing" } },
			});
			assert.deepStrictEqual(done.outcomes.map(line), ["a accepted", "b accepted"]);
			assert.isBelow(done.reads.at(-1)?.at ?? 0, 320_000);
		}),
	);
});

describe("several packages", () => {
	it.effect("holds back what depends on a failed package, never sends it to npm, and publishes the rest", () =>
		Effect.gen(function* () {
			const done = yield* run(
				release([{ name: "a" }, { name: "b", dependsOn: ["a"] }, { name: "c" }, { name: "d", dependsOn: ["b"] }]),
				{ npm: { "a-1.0.0.a.tgz": { stderr: NPM_TEXT } } },
			);
			assert.deepStrictEqual(done.outcomes.map(line), [
				"a failed refused",
				"b held-back dependency-failed",
				"c published",
				"d held-back dependency-failed",
			]);
			assert.deepStrictEqual(
				done.npm.map((each) => each.argv[1]?.split("/").at(-1)),
				["a-1.0.0.a.tgz", "c-1.0.0.a.tgz"],
			);
			assert.strictEqual(done.events.length, 4);
		}),
	);

	it.effect("asks the registry for what is required and not in the release", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "okfit", requires: [{ name: "@okfit/core", version: "2.0.0" }] }]);
			const wanted = key("@okfit/core", "2.0.0");
			const missing = yield* run(plan);
			assert.deepStrictEqual(missing.outcomes.map(line), ["okfit held-back dependency-missing"]);
			assert.strictEqual(missing.npm.length, 0);
			const unread = yield* run(plan, { unreadable: [wanted] });
			assert.deepStrictEqual(unread.outcomes.map(line), ["okfit failed registry-unreadable"]);
			assert.strictEqual(unread.npm.length, 0);
			const there = yield* run(plan, { registry: { [wanted]: { integrity: OURS } } });
			assert.deepStrictEqual(there.outcomes.map(line), ["okfit published"]);
		}),
	);

	it.effect("compares each registry with its own digest, and names the package by its own name", () =>
		Effect.gen(function* () {
			const plan = release([
				{ name: "@okfit/cli", targets: [{}, { registry: OTHER, name: "@other/cli", build: "b" }] },
			]);
			const done = yield* run(plan, {
				registry: {
					[key("@okfit/cli")]: { integrity: integrityOf(tarball("@okfit/cli", "1.0.0", "a")) },
					[key("@other/cli", "1.0.0", OTHER)]: { integrity: integrityOf(tarball("@other/cli", "1.0.0", "b")) },
				},
			});
			assert.deepStrictEqual(done.outcomes.map(line), ["@okfit/cli present", `@okfit/cli@${OTHER} present`]);
			assert.strictEqual(done.npm.length, 0);
		}),
	);

	it.effect("fails a package with a changed file, and sends none of its targets to npm", () =>
		Effect.gen(function* () {
			const plan = release([
				{ name: "a", targets: [{}, { registry: OTHER, build: "b" }] },
				{ name: "b", dependsOn: ["a"] },
				{ name: "c" },
			]);
			const changed = `${tarball("a", "1.0.0", "b").slice(0, -1)} `;
			const done = yield* run(plan, { files: { "a-1.0.0.b.tgz": changed } });
			assert.deepStrictEqual(done.outcomes.map(line), [
				"a failed file-differs",
				`a@${OTHER} failed file-differs`,
				"b held-back dependency-failed",
				"c published",
			]);
			assert.deepStrictEqual(
				done.npm.map((each) => each.argv[1]?.split("/").at(-1)),
				["c-1.0.0.a.tgz"],
			);
		}),
	);

	it.effect("fails a package whose file is missing", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "okfit" }]);
			const done = yield* run({ publish: plan.publish, files: {} });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit failed file-differs"]);
			assert.strictEqual(done.npm.length, 0);
		}),
	);

	it.effect("has sent the first package's event when it is interrupted during the second", () =>
		Effect.gen(function* () {
			const { effect, recorded } = arrange(release([{ name: "a" }, { name: "b" }]), {
				npm: { "b-1.0.0.a.tgz": { hangs: true } },
			});
			const fiber = yield* Effect.forkChild(effect);
			for (let turns = 0; turns < 100 && recorded.npm.length < 2; turns++) yield* TestClock.adjust("1 second");
			assert.strictEqual(recorded.npm.length, 2, "the second publish has not started");
			yield* Fiber.interrupt(fiber);
			assert.deepStrictEqual(
				recorded.events.map((event) => event.type === "package-finished" && line(event.outcome)),
				["a published"],
			);
		}),
	);

	// One warning annotation for a person. Effect's logger never sees the text, so no span records it.
	it.effect("prints npm's error text past the logger, and puts it in no event and no outcome", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { npm: { [FILE]: { stderr: `${NPM_TEXT}\n` } } });
			const printed = (yield* TestConsole.logLines).map(String).filter((text) => text.includes(NPM_TEXT));
			assert.strictEqual(printed.length, 1);
			assert.match(printed[0] ?? "", /^::warning::npm could not publish okfit to /u);
			assert.isFalse(done.lines.some((entry) => entry.message.includes(NPM_TEXT)));
			assert.notInclude(JSON.stringify(done.events), "distinctive");
			assert.notInclude(JSON.stringify(done.outcomes), "distinctive");
		}),
	);
});

describe("a package that is blocked and already there", () => {
	const integrity = (name: string) => ({ integrity: integrityOf(tarball(name, "1.0.0")) });
	const chain = (b: { readonly requires?: ReadonlyArray<{ readonly name: string; readonly version: string }> } = {}) =>
		release([{ name: "a" }, { name: "b", dependsOn: ["a"], ...b }, { name: "c", dependsOn: ["b"] }]);
	const published = (done: { readonly npm: ReadonlyArray<{ readonly argv: ReadonlyArray<string> }> }) =>
		done.npm.map((each) => each.argv[1]?.split("/").at(-1));

	it.effect(
		"is present on a re-run when what it depends on still does not show, and its dependents are held back",
		() =>
			Effect.gen(function* () {
				const first = yield* run(chain(), {
					npm: { "a-1.0.0.a.tgz": { lands: "nothing" }, "c-1.0.0.a.tgz": { stderr: NPM_TEXT } },
				});
				assert.deepStrictEqual(first.outcomes.map(line), ["a accepted", "b published", "c failed refused"]);
				const again = yield* run(chain(), {
					registry: { [key("b")]: integrity("b") },
					npm: { "a-1.0.0.a.tgz": { stderr: CONFLICT } },
				});
				assert.deepStrictEqual(again.outcomes.map(line), [
					"a failed not-visible",
					"b present",
					"c held-back dependency-failed",
				]);
				assert.deepStrictEqual(published(again), ["a-1.0.0.a.tgz"]);
			}),
	);

	it.effect("is present when what it depends on cannot be read", () =>
		Effect.gen(function* () {
			const done = yield* run(chain(), { unreadable: [key("a")], registry: { [key("b")]: integrity("b") } });
			assert.deepStrictEqual(done.outcomes.map(line), [
				"a failed registry-unreadable",
				"b present",
				"c held-back dependency-failed",
			]);
			assert.strictEqual(done.npm.length, 0);
		}),
	);

	it.effect("is present when a required version is gone or cannot be read, and its dependents are held back", () =>
		Effect.gen(function* () {
			const plan = chain({ requires: [{ name: "core", version: "2.0.0" }] });
			for (const unreadable of [[], [key("core", "2.0.0")]]) {
				const done = yield* run(plan, {
					unreadable,
					registry: { [key("a")]: integrity("a"), [key("b")]: integrity("b") },
				});
				assert.deepStrictEqual(done.outcomes.map(line), ["a present", "b present", "c held-back dependency-failed"]);
				assert.strictEqual(done.npm.length, 0);
			}
		}),
	);

	it.effect("is present when its file differs and the index names what the registry holds, and is not lost", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "a" }, { name: "b", dependsOn: ["a"] }]);
			const done = yield* run(plan, {
				files: { "a-1.0.0.a.tgz": tarball("a", "1.0.0", "rebuilt") },
				registry: { [key("a")]: integrity("a") },
			});
			assert.deepStrictEqual(done.outcomes.map(line), ["a present", "b published"]);
			assert.deepStrictEqual(published(done), ["b-1.0.0.a.tgz"]);
		}),
	);

	it.effect("fails a rebuild whose index carries its own digest, as before", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "a", targets: [{ build: "rebuilt" }] }]);
			const done = yield* run(plan, { registry: { [key("a")]: integrity("a") } });
			assert.deepStrictEqual(done.outcomes.map(line), ["a failed digest-differs"]);
			assert.strictEqual(done.npm.length, 0);
		}),
	);

	it.effect("counts as lost when its file differs and what it depends on is lost", () =>
		Effect.gen(function* () {
			const done = yield* run(chain(), {
				files: { "b-1.0.0.a.tgz": tarball("b", "1.0.0", "rebuilt") },
				npm: { "a-1.0.0.a.tgz": { stderr: NPM_TEXT } },
				registry: { [key("b")]: integrity("b") },
			});
			assert.deepStrictEqual(done.outcomes.map(line), [
				"a failed refused",
				"b present",
				"c held-back dependency-failed",
			]);
		}),
	);
});

describe("the environment npm publishes with", () => {
	const identity = {
		ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example.test/marker-url",
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "marker-request-token",
		ACTIONS_RUNTIME_TOKEN: "marker-runtime",
		INPUT_TOKEN: "marker-input",
		NODE_AUTH_TOKEN_KEPT: "kept",
		GITHUB_WORKFLOW_REF: "okfit/okfit/.github/workflows/release.yml@refs/heads/main",
		npm_config_registry: "https://elsewhere.example.test",
	};

	it.effect("has the id-token request variables and the run's own, and none of the action's", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { environment: identity, npm: { [FILE]: { stderr: NPM_TEXT } } });
			const env = done.npm[0]?.env ?? {};
			assert.strictEqual(env.ACTIONS_ID_TOKEN_REQUEST_URL, identity.ACTIONS_ID_TOKEN_REQUEST_URL);
			assert.strictEqual(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, identity.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
			assert.strictEqual(env.GITHUB_WORKFLOW_REF, identity.GITHUB_WORKFLOW_REF);
			assert.isUndefined(env.ACTIONS_RUNTIME_TOKEN);
			assert.isUndefined(env.INPUT_TOKEN);
			assert.isUndefined(env.npm_config_registry);
			assert.isFalse(done.lines.some((entry) => entry.message.includes("marker-")));
		}),
	);
});

describe("a registry that takes the job's identity", () => {
	const identity = {
		ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example.test/marker-url",
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "marker-request-token",
	};
	const identities = { [PNPR]: AUDIENCE };
	const CREDENTIAL = `pnpr_workload_${IDENTITY_TOKEN}`;
	const listed = (provenance = false) =>
		release([
			{
				name: "okfit",
				targets: [{ registry: PNPR, provenance }, { build: "b" }, { registry: OTHER, build: "c", provenance: false }],
			},
		]);

	it.effect("gets the credential and no id-token variables; npm's registry and an unlisted one are as before", () =>
		Effect.gen(function* () {
			const done = yield* run(listed(), { identities, environment: identity });
			assert.deepStrictEqual(done.outcomes.map(line), [
				`okfit@${PNPR} published`,
				"okfit published",
				`okfit@${OTHER} published`,
			]);
			const [ours, npmjs, unlisted] = done.npm;

			assert.strictEqual(ours?.userconfig, `//pnpr.example.test/:_authToken=${CREDENTIAL}\n`);
			assert.isNotOk(ours?.env.ACTIONS_ID_TOKEN_REQUEST_URL);
			assert.isNotOk(ours?.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
			assert.includeMembers([...(ours?.argv ?? [])], ["--provenance=false", "--fetch-retries=0"]);

			assert.strictEqual(npmjs?.userconfig, "");
			assert.strictEqual(npmjs?.env.ACTIONS_ID_TOKEN_REQUEST_URL, identity.ACTIONS_ID_TOKEN_REQUEST_URL);
			assert.strictEqual(npmjs?.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, identity.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
			assert.notInclude(npmjs?.argv ?? [], "--fetch-retries=0");

			// The credential of the first target is gone before the third, which shares its configuration.
			assert.strictEqual(unlisted?.userconfig, "");
			assert.isUndefined(unlisted?.env.ACTIONS_ID_TOKEN_REQUEST_URL);
			assert.isUndefined(unlisted?.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
			assert.notInclude(unlisted?.argv ?? [], "--fetch-retries=0");
		}),
	);

	it.effect("mints after every read for the target and right before npm, for the listed registry alone", () =>
		Effect.gen(function* () {
			const plan = release([
				{ name: "okfit", requires: [{ name: "core", version: "2.0.0" }], targets: [{ registry: `${PNPR}/` }, {}] },
			]);
			const done = yield* run(plan, {
				identities,
				registry: {
					[key("core", "2.0.0", `${PNPR}/`)]: { integrity: OURS },
					[key("core", "2.0.0")]: { integrity: OURS },
				},
			});
			const first = done.order.findIndex((entry) => entry.startsWith("npm "));
			const steps = done.order.slice(0, first + 1).filter((entry) => !entry.startsWith("mask "));
			assert.deepStrictEqual(steps, [
				`read ${key("core", "2.0.0", `${PNPR}/`)}`,
				`read ${key("okfit", "1.0.0", `${PNPR}/`)}`,
				`read ${key("okfit", "latest", PNPR)}`,
				`mint ${AUDIENCE}`,
				`npm ${FILE} ${PNPR}/`,
			]);
			assert.strictEqual(done.order.filter((entry) => entry.startsWith("mint ")).length, 1);
		}),
	);

	it.effect("masks the token and the credential, and puts neither in a log line, an event or an outcome", () =>
		Effect.gen(function* () {
			const done = yield* run(release([{ name: "okfit", targets: [{ registry: PNPR, provenance: false }] }]), {
				identities,
				npm: { [FILE]: { stderr: `${NPM_TEXT}\n` } },
			});
			assert.deepStrictEqual(done.masked, [IDENTITY_TOKEN, CREDENTIAL]);
			const said = JSON.stringify([done.lines, done.events, done.outcomes]);
			assert.notInclude(said, "identity-marker");
		}),
	);

	it.effect("mints nothing for a version that is already there, and reads without the credential", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "okfit", targets: [{ registry: PNPR }] }]);
			const done = yield* run(plan, { identities, registry: { [key("okfit", "1.0.0", PNPR)]: { integrity: OURS } } });
			assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${PNPR} present`]);
			assert.deepStrictEqual(done.masked, []);
		}),
	);

	it.effect("gives npm the registry with one trailing slash, however the plan writes it, and reports the plan's", () =>
		Effect.gen(function* () {
			for (const written of [`${PNPR}/npm/~savvy`, `${PNPR}/npm/~savvy/`, `${PNPR}/npm/~savvy//`]) {
				const plan = release([{ name: "okfit", targets: [{ registry: written, provenance: false }] }]);
				const done = yield* run(plan, { identities: { [`${PNPR}/npm/~savvy`]: AUDIENCE } });
				assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${written} published`]);
				const argv = done.npm[0]?.argv ?? [];
				assert.strictEqual(argv[argv.indexOf("--registry") + 1], `${PNPR}/npm/~savvy/`);
				assert.strictEqual(done.npm[0]?.userconfig, `//pnpr.example.test/npm/~savvy/:_authToken=${CREDENTIAL}\n`);
			}
		}),
	);

	it.effect("gives npm and the credential the address as a URL reads it: the host's case and default port", () =>
		Effect.gen(function* () {
			const written = "https://PNPR.Example.test:443/npm";
			const plan = release([{ name: "okfit", targets: [{ registry: written, provenance: false }] }]);
			const done = yield* run(plan, { identities: { [`${PNPR}/npm`]: AUDIENCE } });
			assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${written} published`]);
			const argv = done.npm[0]?.argv ?? [];
			assert.strictEqual(argv[argv.indexOf("--registry") + 1], `${PNPR}/npm/`);
			assert.strictEqual(done.npm[0]?.userconfig, `//pnpr.example.test/npm/:_authToken=${CREDENTIAL}\n`);
		}),
	);

	it.effect("masks the credential before npm starts, so that npm repeating it shows nothing", () =>
		Effect.gen(function* () {
			const done = yield* run(release([{ name: "okfit", targets: [{ registry: PNPR, provenance: false }] }]), {
				identities,
				npm: { [FILE]: { stderr: `npm error bad credential ${CREDENTIAL}\n` } },
			});
			const npm = done.order.findIndex((entry) => entry.startsWith("npm "));
			for (const value of [IDENTITY_TOKEN, CREDENTIAL]) {
				const mask = done.order.indexOf(`mask ${value}`);
				assert.isAtLeast(mask, 0);
				assert.isBelow(mask, npm);
			}
		}),
	);

	it.effect("takes the credential out again after npm refuses", () =>
		Effect.gen(function* () {
			const done = yield* run(listed(), { identities, npm: { [FILE]: { stderr: NPM_TEXT } } });
			assert.strictEqual(done.outcomes.map(line)[0], `okfit@${PNPR} failed refused`);
			assert.isTrue(done.configWrites.some((written) => written.includes(CREDENTIAL)));
			assert.strictEqual(done.configWrites.at(-1), "");
			assert.strictEqual(done.npm.at(-1)?.userconfig, "");
		}),
	);

	it.effect("takes the credential out again when the run is interrupted during npm", () =>
		Effect.gen(function* () {
			const { effect, recorded } = arrange(release([{ name: "okfit", targets: [{ registry: PNPR }] }]), {
				identities,
				npm: { [FILE]: { hangs: true } },
			});
			const fiber = yield* Effect.forkChild(effect);
			for (let turns = 0; turns < 100 && recorded.npm.length < 1; turns++) yield* TestClock.adjust("1 second");
			assert.strictEqual(recorded.npm.length, 1, "npm has not started");
			assert.include(recorded.configWrites.at(-1) ?? "", CREDENTIAL);
			yield* Fiber.interrupt(fiber);
			assert.strictEqual(recorded.configWrites.at(-1), "");
		}),
	);

	it.effect("says a credential that cannot be written is that, and nothing about the job's permissions", () =>
		Effect.gen(function* () {
			const done = yield* run(release([{ name: "okfit", targets: [{ registry: PNPR }] }]), {
				identities,
				credentialUnwritable: true,
			});
			assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${PNPR} failed refused`]);
			assert.strictEqual(done.npm.length, 0);
			const log = done.lines.map((entry) => entry.message).join("\n");
			assert.include(log, "npm's configuration");
			assert.notInclude(log, "id-token");
		}),
	);

	it.effect("does npm's check on latest itself there: a lower version is refused and nothing is minted", () =>
		Effect.gen(function* () {
			for (const [version, latest] of [
				["1.0.0", "1.0.1"],
				["9.0.0", "10.0.0"],
			] as const) {
				const plan = release([{ name: "okfit", version, targets: [{ registry: PNPR }] }]);
				const done = yield* run(plan, { identities, latest: { [key("okfit", "latest", PNPR)]: latest } });
				assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${PNPR} failed refused`]);
				assert.deepStrictEqual(done.masked, []);
				assert.strictEqual(done.npm.length, 0);
				assert.isTrue(done.lines.some((entry) => entry.message.includes(latest) && entry.message.includes(version)));
			}
		}),
	);

	it.effect("publishes there when latest is lower, and fails when latest cannot be read", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "okfit", targets: [{ registry: PNPR }] }]);
			const latest = key("okfit", "latest", PNPR);
			const higher = yield* run(plan, { identities, latest: { [latest]: "0.9.0" } });
			assert.deepStrictEqual(higher.outcomes.map(line), [`okfit@${PNPR} published`]);
			const unread = yield* run(plan, { identities, unreadable: [latest] });
			assert.deepStrictEqual(unread.outcomes.map(line), [`okfit@${PNPR} failed registry-unreadable`]);
			assert.strictEqual(unread.reads.filter((read) => read.key === latest).length, 3);
			assert.deepStrictEqual(unread.masked, []);
		}),
	);

	it.effect("calls a version that is already there present, whatever latest is", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "okfit", targets: [{ registry: PNPR }] }]);
			const done = yield* run(plan, {
				identities,
				registry: { [key("okfit", "1.0.0", PNPR)]: { integrity: OURS } },
				latest: { [key("okfit", "latest", PNPR)]: "2.0.0" },
			});
			assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${PNPR} present`]);
		}),
	);

	it.effect("says in the log that latest and the version cannot be compared, and publishes nothing", () =>
		Effect.gen(function* () {
			const plan = release([{ name: "okfit", targets: [{ registry: PNPR }] }]);
			const done = yield* run(plan, { identities, latest: { [key("okfit", "latest", PNPR)]: "not-a-version" } });
			assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${PNPR} failed registry-unreadable`]);
			assert.strictEqual(done.npm.length, 0);
			assert.isTrue(done.lines.some((entry) => entry.message.includes("latest there is not-a-version")));
		}),
	);

	it.effect("leaves the check to npm on every other registry", () =>
		Effect.gen(function* () {
			const done = yield* run(one(), { latest: { [key("okfit", "latest")]: "2.0.0" } });
			assert.deepStrictEqual(done.outcomes.map(line), ["okfit published"]);
			assert.isFalse(done.reads.some((read) => read.key === key("okfit", "latest")));
		}),
	);

	it.effect("publishes without provenance to a listed registry, and says so once", () =>
		Effect.gen(function* () {
			const done = yield* run(release([{ name: "okfit", targets: [{ registry: PNPR, provenance: true }] }]), {
				identities,
			});
			assert.deepStrictEqual(done.outcomes.map(line), [`okfit@${PNPR} published`]);
			const argv = done.npm[0]?.argv ?? [];
			assert.include(argv, "--provenance=false");
			assert.notInclude(argv, "--provenance");
			const warned = done.lines.filter((entry) => entry.level === "Warn" && entry.message.includes("provenance"));
			assert.strictEqual(warned.length, 1);
			assert.include(warned[0]?.message ?? "", "okfit");
			assert.include(warned[0]?.message ?? "", PNPR);
		}),
	);

	it.effect("refuses the target when no token can be minted, says what the job needs, and goes on", () =>
		Effect.gen(function* () {
			const done = yield* run(listed(), { identities, mintFails: true });
			assert.deepStrictEqual(done.outcomes.map(line), [
				`okfit@${PNPR} failed refused`,
				"okfit published",
				`okfit@${OTHER} published`,
			]);
			assert.strictEqual(done.npm.length, 2);
			assert.isTrue(done.lines.some((entry) => entry.message.includes("id-token: write")));
		}),
	);
});

describe("the download", () => {
	const failure = (world: Parameters<typeof arrange>[1]) =>
		Effect.gen(function* () {
			const { effect, recorded } = arrange(one(), world);
			const result = yield* turn(yield* Effect.forkChild(Effect.result(effect)));
			assert.isTrue(Result.isFailure(result), "expected the step to fail");
			assert.strictEqual(recorded.npm.length, 0);
			assert.strictEqual(recorded.events.length, 0);
			if (!Result.isFailure(result)) return "";
			assert.strictEqual(result.failure._tag, "PublishStepError");
			assert.notInclude(result.failure.message, JOB_TOKEN);
			assert.notInclude(result.failure.message, "signed-marker");
			return result.failure.message;
		});

	it.effect("asks GitHub for the artifact with the job's token, and the signed address without it", () =>
		Effect.gen(function* () {
			const done = yield* run(one());
			assert.deepStrictEqual(
				done.requests.map((request) => request.url),
				["https://api.example.test/repos/okfit/okfit/actions/artifacts/77/zip", SIGNED],
			);
			assert.strictEqual(done.requests[0]?.headers.authorization, `Bearer ${JOB_TOKEN}`);
			assert.isUndefined(done.requests[1]?.headers.authorization);
			// Followed by hand: a fetch client left to follow it would choose what the next host gets.
			assert.strictEqual(done.requests[0]?.redirect, "manual");
		}),
	);

	it.effect("fails the step, publishing nothing, when it cannot be had", () =>
		Effect.gen(function* () {
			assert.include(yield* failure({ token: null }), "token");
			assert.include(yield* failure({ http: () => new Response("gone", { status: 410 }) }), "410");
			assert.include(
				yield* failure({ http: (url) => (url === SIGNED ? new Response("no", { status: 403 }) : undefined) }),
				"403",
			);
			assert.include(
				yield* failure({ http: (url) => (url === SIGNED ? new Response("x".repeat(1001)) : undefined) }),
				"1000",
			);
			assert.include(yield* failure({ unzipFails: true }), "unpacked");
		}),
	);
});
