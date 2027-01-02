/**
 * The program-wide built-in flags `main()` installs through `CliConfigLive`:
 * core's `--wizard` is trimmed from help and from parsing, the rest stay.
 */

import { describe, expect, it } from "@effect/vitest";
import { CliAudience, CliExit } from "@effected/cli-kit";
import { Effect, Layer } from "effect";
import { GlobalFlag } from "effect/cli";

import { AppLive, CliConfigLive, CliPlatform, rootCommand, runRoot } from "../src/cli/index.js";
import { Capture } from "./utils/capture.js";

/** Run the real root command with `argv`, as `main()` composes it (minus `CliRuntime.main`). */
const run = (argv: ReadonlyArray<string>, config: Layer.Layer<never>) =>
	Capture.run(
		CliAudience.runWith(rootCommand, { version: "0.0.0" })(argv).pipe(
			Effect.provide(Layer.merge(AppLive, config)),
			Effect.provide(CliPlatform),
		),
	);

describe("CliConfigLive", () => {
	it.effect("keeps --help, --version, --completions and --log-level in help", () =>
		Effect.gen(function* () {
			const help = (yield* run(["--help"], CliConfigLive)).stdout.join("\n");
			for (const flag of ["--help", "--version", "--completions", "--log-level"]) {
				expect(help).toContain(flag);
			}
		}),
	);

	it.effect("drops core's --wizard from help", () =>
		Effect.gen(function* () {
			const help = (yield* run(["--help"], CliConfigLive)).stdout.join("\n");
			expect(help).not.toContain("--wizard");
			// Control: without the layer core lists it, so the assertion above can fail.
			const untrimmed = (yield* run(["--help"], Layer.empty)).stdout.join("\n");
			expect(untrimmed).toContain("--wizard");
		}),
	);

	it.effect("rejects --wizard as an unrecognized flag", () =>
		Effect.gen(function* () {
			const stdout: Array<string> = [];
			const stderr: Array<string> = [];
			const exit = yield* CliAudience.runWith(rootCommand, { version: "0.0.0" })(["--wizard"]).pipe(
				Effect.provide(Layer.merge(AppLive, CliConfigLive)),
				Effect.provide(CliPlatform),
				Effect.provide(Capture.layer(stdout, stderr)),
				Effect.provide(CliExit.layer),
				Effect.exit,
			);
			expect(exit._tag).toBe("Failure");
			expect([...stdout, ...stderr].join("\n")).toContain("Unrecognized flag: --wizard");
		}),
	);

	// Under `CliRuntime.main` the kit's own wizard gate also drops `--wizard`
	// from a run that cannot prompt, so only an INTERACTIVE run (a person at a
	// terminal) tells the trim apart from the gate.
	it.effect("keeps --wizard out of an interactive run under CliRuntime.main", () =>
		Effect.gen(function* () {
			const program = (config: Layer.Layer<never>) =>
				CliAudience.runWith(rootCommand, { version: "0.0.0" })(["--help"]).pipe(
					Effect.provide(Layer.merge(AppLive, config)),
					Effect.provide(CliPlatform),
				);
			const trimmed = yield* Capture.main(program(CliConfigLive), { tty: true });
			expect(trimmed.exitCode).toBe(0);
			expect(trimmed.stdout.join("\n")).toContain("--log-level");
			expect(trimmed.stdout.join("\n")).not.toContain("--wizard");
			const untrimmed = yield* Capture.main(program(Layer.empty), { tty: true });
			expect(untrimmed.stdout.join("\n")).toContain("--wizard");
			// And with `--human` given explicitly, the kit's restore does not bring it back.
			const human = yield* Capture.main(
				CliAudience.runWith(rootCommand, { version: "0.0.0" })(["--human", "--help"]).pipe(
					Effect.provide(Layer.merge(AppLive, CliConfigLive)),
					Effect.provide(CliPlatform),
				),
				{ tty: true },
			);
			expect(human.stdout.join("\n")).not.toContain("--wizard");
		}),
	);
});

// A deploy reads exit 0 of `cloudflare check` as a pass, and core's built-in flags act wherever they stand, a flag's
// missing value included.
describe("runRoot", () => {
	const main = (argv: ReadonlyArray<string>) =>
		Capture.main(
			runRoot("0.0.0")(argv).pipe(Effect.provide(Layer.merge(AppLive, CliConfigLive)), Effect.provide(CliPlatform)),
		);

	// `=false` and `--no-help` count as given to core, which then prints the help and exits 0.
	const builtIns = [
		...["--help", "-h", "--help=true", "--help=false", "--no-help", "-h=true"],
		...["--version", "-v", "--version=true", "--version=false", "--no-version", "-v=true", "-hv", "-vh"],
		...["--completions zsh", "--completions=zsh"],
		...["--wizard", "--wizard=true", "--no-wizard"],
		...["--log-level debug", "--log-level=debug"],
	];

	it("covers every built-in flag the installed effect/cli has", () => {
		expect(GlobalFlag.BuiltIns).toEqual([
			GlobalFlag.Help,
			GlobalFlag.Version,
			GlobalFlag.Wizard,
			GlobalFlag.Completions,
			GlobalFlag.LogLevel,
		]);
	});

	it.effect("makes cloudflare check a usage error when a built-in flag stands beside another argument", () =>
		Effect.gen(function* () {
			for (const builtIn of builtIns.map((each) => each.split(" "))) {
				for (const argv of [
					["cloudflare", "check", "--app", ...builtIn],
					["cloudflare", "check", "--app", ...builtIn, "--prefix", "shop"],
					["cloudflare", "check", ...builtIn, "--app", "orders"],
					["cloudflare", "check", ...builtIn, "extra"],
					["cloudflare", "check", ...builtIn, "--help"],
					[...builtIn, "cloudflare", "check", "--app", "orders"],
					["cloudflare", ...builtIn, "check", "--app", "orders"],
					["--audience", "ci", "cloudflare", "--agent=false", "check", "--app", ...builtIn],
				]) {
					const result = yield* main(argv);
					expect([argv.join(" "), result.exitCode, result.stdout]).toEqual([argv.join(" "), 64, []]);
				}
			}
		}),
	);

	it.effect("leaves every other use of them as it is", () =>
		Effect.gen(function* () {
			for (const [argv, expected] of [
				[["cloudflare", "check", "--help"], "savvy cloudflare check"],
				[["cloudflare", "check", "-h"], "savvy cloudflare check"],
				[["--ci", "cloudflare", "check", "--help"], "savvy cloudflare check"],
				[["--help", "cloudflare", "check"], "savvy cloudflare check"],
				[["cloudflare", "check", "--version"], "0.0.0"],
				[["cloudflare", "--help"], "savvy cloudflare"],
				[["--help"], "savvy"],
				[["--version"], "0.0.0"],
				[["--completions", "zsh"], "#compdef savvy"],
				[["check", "--help", "--lint-only"], "savvy check"],
				[["cloudflare", "migrate", "check", "--help"], "savvy cloudflare migrate"],
				[["repos", "pin", "cloudflare", "check", "--help"], "savvy repos pin"],
				[["--log-level", "debug", "cloudflare", "migrate", "--help"], "savvy cloudflare migrate"],
			] as const) {
				const result = yield* main(argv);
				expect([argv.join(" "), result.exitCode]).toEqual([argv.join(" "), 0]);
				expect(result.stdout.join("\n")).toContain(expected);
			}
		}),
	);
});
