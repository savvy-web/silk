// The one place the engine reads the host process for a caller that supplies no context: a Cloudflare app's config is
// evaluated by `cf build`, which hands `contract()` neither an environment nor a directory. It is a host adapter, so
// `__test__/boundaries.test.ts` skips this directory by name, as it skips lint/ and commitlint/. Keep nothing else here.

/** The environment of the process evaluating a config. */
export const hostEnvironment = (): Record<string, string | undefined> => process.env;

/** The working directory of the process evaluating a config. */
export const hostDirectory = (): string => process.cwd();
