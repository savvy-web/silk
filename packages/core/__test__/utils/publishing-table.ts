/** Which manifests are published. Shared with silk-engine's test, so the two answers cannot drift apart. */
export const PUBLISHING_TABLE: ReadonlyArray<
	readonly [label: string, manifest: Readonly<Record<string, unknown>>, published: boolean]
> = [
	["private with a keyed target", { private: true, publishConfig: { targets: { npm: true } } }, true],
	["private with public access", { private: true, publishConfig: { access: "public" } }, true],
	["private with restricted access", { private: true, publishConfig: { access: "restricted" } }, true],
	["no private flag", {}, true],
	["private alone", { private: true }, false],
	["private with an empty targets map", { private: true, publishConfig: { targets: {} } }, false],
	["private with the old array targets", { private: true, publishConfig: { targets: ["npm"] } }, false],
	["private with private access", { private: true, publishConfig: { access: "private" } }, false],
	["private as a string", { private: "true" }, true],
	["private with a null publishConfig", { private: true, publishConfig: null }, false],
];
