/**
 * Manifests and workspace files of silk, okfit and effected, reduced: the shapes an update meets, with their own
 * indentation, comments and final newlines. Each is kept as text, so a test can compare bytes.
 *
 * Helper code only: files here are not tests.
 */

/** Silk: tabs, a catalog that holds Biome, a published package with a peer. */
export const SILK: Readonly<Record<string, string>> = {
	"/repo/package.json": `{
	"name": "@savvy-web/silk-workspace",
	"version": "0.0.0",
	"private": true,
	"type": "module",
	"scripts": {
		"lint:fix": "biome check --write"
	},
	"devDependencies": {
		"@biomejs/biome": "catalog:lint",
		"@effected/plugin": "catalog:effected:exact",
		"@savvy-web/silk": "workspace:*",
		"tsx": "catalog:effected"
	},
	"engines": {
		"node": ">=24.11.0"
	},
	"devEngines": {
		"packageManager": {
			"name": "pnpm",
			"version": "12.30.1",
			"onFail": "download"
		},
		"runtime": [
			{
				"name": "node",
				"version": "26.10.0",
				"onFail": "ignore"
			}
		]
	}
}
`,
	"/repo/packages/silk/package.json": `{
	"name": "@savvy-web/silk",
	"version": "6.0.5",
	"dependencies": {
		"@savvy-web/silk-core": "workspace:*",
		"mdast-util-heading-range": "^4.0.0"
	},
	"devDependencies": {
		"@types/mdast": "~4.0.4",
		"typescript": "catalog:effected"
	},
	"peerDependencies": {
		"@types/mdast": "~4.0.0",
		"typescript": "catalog:effected:peers"
	},
	"engines": {
		"node": ">=24.11.0"
	}
}
`,
	"/repo/pnpm-workspace.yaml": `catalogMode: strict
catalogs:
  lint:
    "@biomejs/biome": 2.6.11
    husky: ^9.1.7
configDependencies:
  "@effected/pnpm-plugin-effected": 0.33.2
  "@okfit/pnpm-plugin-okfit": 0.1.14
minimumReleaseAge: 1440
minimumReleaseAgeExclude:
  - "@savvy-web/*"
  - pnpm
packages:
  - packages/*
`,
};

/** Okfit: a second runtime, a member indented with spaces, a workspace file with comments and a blank line. */
export const OKFIT: Readonly<Record<string, string>> = {
	"/repo/package.json": `{
	"name": "okfit-workspace",
	"private": true,
	"devDependencies": {
		"@savvy-web/silk": "catalog:silk",
		"pluginfinity": "^0.9.3",
		"tsx": "catalog:effected"
	},
	"devEngines": {
		"packageManager": {
			"name": "pnpm",
			"version": "12.31.0",
			"onFail": "download"
		},
		"runtime": [
			{
				"name": "node",
				"version": "26.15.0",
				"onFail": "ignore"
			},
			{
				"name": "bun",
				"version": "1.4.2",
				"onFail": "ignore"
			}
		]
	}
}
`,
	"/repo/packages/plugin/package.json": `{
  "name": "@okfit/plugin",
  "version": "0.1.0",
  "devDependencies": {
    "pluginfinity": "0.9.3"
  }
}
`,
	"/repo/pnpm-workspace.yaml": `# A comment the update keeps.
autoInstallPeers: true
configDependencies:
  # The plugin that serves the silk catalogs.
  '@savvy-web/pnpm-plugin-silk': 6.2.0
  "@tsdoctor/pnpm-plugin-tsdoctor": 0.2.21 # pinned with its integrity elsewhere
minimumReleaseAgeExclude:
  - "@savvy-web/pnpm-plugin-silk"

packages:
  - packages/*
`,
};

/** Effected: operators, integrity suffixes, compound ranges, no final newline in one manifest. */
export const EFFECTED: Readonly<Record<string, string>> = {
	"/repo/package.json": `{
	"name": "@effected/workspace",
	"private": true,
	"devDependencies": {
		"@biomejs/biome": "^2.6.9",
		"@savvy-web/silk": "catalog:silk",
		"effect": "catalog:effected"
	},
	"devEngines": {
		"packageManager": {
			"name": "pnpm",
			"version": "^12.31.0+sha512.0123456789abcdef",
			"onFail": "download"
		},
		"runtime": {
			"name": "node",
			"version": "^26.15.0",
			"onFail": "ignore"
		}
	},
	"packageManager": "pnpm@12.31.0+sha512.0123456789abcdef"
}
`,
	"/repo/packages/npm/package.json": `{
	"name": "@effected/npm",
	"version": "0.42.1",
	"dependencies": {
		"ini": "~7.0.0",
		"semver": ">=7.0.0 <8.0.0"
	},
	"devDependencies": {
		"ini": "7.0.0"
	},
	"peerDependencies": {
		"ini": "^7.0.0 || ^6.0.0"
	}
}`,
	"/repo/pnpm-workspace.yaml": `autoInstallPeers: true
configDependencies:
  "@savvy-web/pnpm-plugin-silk": 6.2.0+sha512-abc
packages:
  - packages/*
`,
	"/repo/pnpm-lock.yaml": `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies:
      '@savvy-web/pnpm-plugin-silk':
        specifier: 6.2.0
        version: 6.2.0

packages:

  '@savvy-web/pnpm-plugin-silk@6.2.0':
    resolution: {integrity: sha512-B+wuXLLpqfQnEOwAWfuVAOsM/Tq1t0VAM/LoOmgZ3VtnoZfGhANFI9lXit+OiLytII17XterFZ7qV+6BZWpJSQ==}

snapshots:

  '@savvy-web/pnpm-plugin-silk@6.2.0': {}

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

catalogs:
  silk:
    '@biomejs/biome':
      specifier: 2.6.11
      version: 2.6.11

importers:

  .:
    devDependencies:
      '@savvy-web/silk':
        specifier: catalog:silk
        version: 6.0.5(typescript@6.0.0)
`,
};

/** A repository of one package: no workspace file, Effected's lockfile for its catalogs and importer. */
export const SINGLE: Readonly<Record<string, string>> = {
	"/repo/package.json": `{
	"name": "single",
	"devDependencies": {
		"@savvy-web/silk": "catalog:silk",
		"ini": "^7.0.0"
	},
	"devEngines": {
		"packageManager": {
			"name": "pnpm",
			"version": "12.30.0",
			"onFail": "download"
		},
		"runtime": {
			"name": "node",
			"version": "26.10.0"
		}
	}
}
`,
	"/repo/pnpm-lock.yaml": EFFECTED["/repo/pnpm-lock.yaml"] as string,
};
