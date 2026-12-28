import * as Renovate from "@savvy-web/sdk/renovate";
import { describe, expect, it } from "vitest";
import * as Core from "../../src/index.js";

// The section text is the SDK's, which pins its bytes. What core owes is its public names: the engine, silk and the
// actions import them from here.
describe("managed section exports", () => {
	const names: ReadonlyArray<readonly [name: string, core: unknown, sdk: unknown]> = [
		["LIFECYCLE_SCRIPTS_CONFIG_KEY", Core.LIFECYCLE_SCRIPTS_CONFIG_KEY, Renovate.LIFECYCLE_SCRIPTS_CONFIG_KEY],
		["SavvyBaseSection", Core.SavvyBaseSection, Renovate.SavvyBaseSection],
		["SavvyHooksSection", Core.SavvyHooksSection, Renovate.SavvyHooksSection],
		["SavvyInstallSection", Core.SavvyInstallSection, Renovate.SavvyInstallSection],
		["SavvyOkfSection", Core.SavvyOkfSection, Renovate.SavvyOkfSection],
		["SavvyToolchainSection", Core.SavvyToolchainSection, Renovate.SavvyToolchainSection],
		["publishesBuiltLinkDirectory", Core.publishesBuiltLinkDirectory, Renovate.publishesBuiltLinkDirectory],
		["savvyBasePreamble", Core.savvyBasePreamble, Renovate.savvyBasePreamble],
		["savvyHooksHygiene", Core.savvyHooksHygiene, Renovate.savvyHooksHygiene],
		["savvyInstallBlock", Core.savvyInstallBlock, Renovate.savvyInstallBlock],
		["savvyInstallDeps", Core.savvyInstallDeps, Renovate.savvyInstallDeps],
		["savvyOkfBlock", Core.savvyOkfBlock, Renovate.savvyOkfBlock],
		["savvyOkfSync", Core.savvyOkfSync, Renovate.savvyOkfSync],
		["savvyToolSection", Core.savvyToolSection, Renovate.savvyToolSection],
		["savvyToolchainCheck", Core.savvyToolchainCheck, Renovate.savvyToolchainCheck],
	];

	it("every section name core exports is the SDK's", () => {
		for (const [name, core, sdk] of names) {
			expect(core, name).toBeDefined();
			expect(core, name).toBe(sdk);
		}
	});
});
