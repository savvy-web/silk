import { PnpmConfigPlugin } from "rolldown-pnpm-config";

// Holds the catalog literal at its PnpmConfigPlugin(...) call, which the upgrade CLI walks statically.
// The annotation names the return type, which inference would have to reach through rolldown, not a dependency here.
const plugin: ReturnType<typeof PnpmConfigPlugin> = PnpmConfigPlugin({
	name: "@savvy-web/pnpm-plugin-silk",
	catalogs: {
		/**
		 * The family catalog: every publishable `@savvy-web/*` package of this repository at its
		 * next release version, consumed as `catalog:silk` (dependencies) and `catalog:silk:peers`
		 * (peers). The root `pnpm catalog:sync` keeps it current; never edit a version by hand.
		 *
		 * `@savvy-web/pnpm-plugin-silk` is deliberately ABSENT and must stay absent. It is the
		 * package this catalog ships inside: catalogue it, and every catalog rewrite bumps the
		 * plugin, which invalidates the catalog, which writes another changeset — an infinite
		 * release loop. The omission is the termination condition, not an oversight.
		 */
		silk: {
			packages: {
				"@savvy-web/cli": {
					dependency: "^6.5.0",
					peer: { value: "^6.5.0", strategy: "lock-minor" },
					source: "workspace",
				},
				"@savvy-web/mcp": {
					dependency: "^6.5.0",
					peer: { value: "^6.5.0", strategy: "lock-minor" },
					source: "workspace",
				},
				"@savvy-web/silk": {
					dependency: "^6.5.0",
					peer: { value: "^6.5.0", strategy: "lock-minor" },
					source: "workspace",
				},
				"@savvy-web/silk-core": {
					dependency: "^6.5.0",
					peer: { value: "^6.5.0", strategy: "lock-minor" },
					source: "workspace",
				},
				"@savvy-web/silk-engine": {
					dependency: "^6.5.0",
					peer: { value: "^6.5.0", strategy: "lock-minor" },
					source: "workspace",
				},
			},
		},
		/**
		 * The Cloudflare tools of a repository with Workers, each at a release that works with the others. They are
		 * optional peers of `@savvy-web/silk`, so a repository with no Worker installs none of them. Each peer is a range
		 * from the pin up: a later minor beside silk is no unmet peer.
		 */
		cloudflare: {
			packages: {
				"@cloudflare/config": {
					dependency: "1.3.1",
					peer: { value: "^1.3.1", strategy: "lock" },
				},
				"@cloudflare/vite-plugin": {
					dependency: "2.2.3",
					peer: { value: "^2.2.3", strategy: "lock" },
				},
				"@cloudflare/vitest-plugin": {
					dependency: "1.13.2",
					peer: { value: "^1.13.2", strategy: "lock" },
				},
				"@cloudflare/workers-types": {
					dependency: "^5.20261229.1",
					peer: { value: "^5.20261229.1", strategy: "lock" },
				},
				cf: {
					dependency: "1.4.0",
					peer: { value: "^1.4.0", strategy: "lock" },
				},
				wrangler: {
					dependency: "4.177.0",
					peer: { value: "^4.177.0", strategy: "lock" },
				},
			},
		},
		lint: {
			packages: {
				"@biomejs/biome": {
					dependency: "2.6.11",
					peer: { value: "2.6.11", strategy: "lock" },
				},
				"@changesets/cli": {
					dependency: "^3.2.0",
					peer: { value: "^3.2.0", strategy: "lock" },
				},
				"@commitlint/cli": {
					dependency: "^21.3.0",
					peer: { value: "^21.3.0", strategy: "lock" },
				},
				"@commitlint/config-conventional": {
					dependency: "^21.3.0",
					peer: { value: "^21.3.0", strategy: "lock" },
				},
				husky: {
					dependency: "^9.1.7",
					peer: { value: "^9.1.7", strategy: "lock" },
				},
				"lint-staged": {
					dependency: "^17.7.0",
					peer: { value: "^17.7.0", strategy: "lock" },
				},
				"markdownlint-cli2": {
					dependency: "^0.25.0",
					peer: { value: "^0.25.0", strategy: "lock" },
				},
				"markdownlint-cli2-formatter-codequality": {
					dependency: "^0.0.8",
					peer: { value: "^0.0.8", strategy: "lock" },
				},
				turbo: {
					dependency: "^2.11.17",
					peer: { value: "^2.11.17", strategy: "lock" },
				},
			},
		},
	},
	minimumReleaseAge: 1440,
	minimumReleaseAgeExclude: [
		"@oxc-parser/*",
		"@savvy-web/*",
		"@okfit/*",
		"@pluginfinity/*",
		"@pnpm/*",
		"@tsdoctor/*",
		"@vitest/*",
		"@vitest-agent/*",
		"oxc-parser",
		"pluginfinity",
		"pnpm",
		"reposets",
		"rolldown-pnpm-config",
		"rspress-plugin-api-extractor",
		"runtime-resolver",
		"std-osc8",
		"vitepress-plugin-api-extractor",
		"vitest",
		"vitest-bats",
		"yarn",
	],
	// What `rolldown-pnpm-config sync` owns: the `silk` catalog, kept at every publishable
	// `@savvy-web/*` package's next release version. The plugin package itself is always left out,
	// which is what lets the release loop terminate; `@savvy-web/ai-plugins` has no
	// `publishConfig.access` and so is never a member. No breaking-floor pass: the family pins its
	// siblings with `workspace:*`. `--local` compares the remaining served catalogs (`cloudflare`,
	// `lint` and their `:peers`) with the root pnpm-workspace.yaml.
	sync: {
		catalog: "silk",
		members: { scope: "@savvy-web/*" },
		commit: { scope: "pnpm-plugin-silk" },
	},
	local: {
		minimumReleaseAgeExclude: {
			value: ["@effected/pnpm-plugin-effected", "@vitest-agent/pnpm-plugin-vitest-agent"],
			strategy: "merge",
		},
	},
	publicHoistPattern: {
		excludeByRepo: {
			// @savvy-web/cli and @savvy-web/mcp are gone from `value` below (silk
			// now owns the `savvy`/`savvy-mcp` bins itself as shims, systems#631),
			// so there is nothing left to exclude for either of them here.
		},
		value: [
			"@changesets/cli",
			"@commitlint/cli",
			"@commitlint/config-conventional",
			"@commitlint/cz-commitlint",
			"husky",
			"lint-staged",
			"markdownlint-cli2",
			"markdownlint-cli2-formatter-codequality",
			"turbo",
		],
	},
	allowBuilds: {
		"@parcel/watcher": true,
		"better-sqlite3": true,
		"core-js": true,
		esbuild: true,
		"msgpackr-extract": true,
		// The runtime under `cf` and `wrangler` of the `cloudflare` catalog.
		workerd: true,
	},
	allowedDeprecatedVersions: {
		glob: "*",
		inflight: "*",
		"prebuild-install": "*",
		"@types/acorn": "*",
		"git-raw-commits": "*",
		"node-domexception": "*",
	},
	strictDepBuilds: true,
	blockExoticSubdeps: true,
});

export default plugin;
