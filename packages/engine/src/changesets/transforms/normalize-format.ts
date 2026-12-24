// Changelog transform: remove empty sections and empty lists, and join bullet lists that meet.
//
// Kit transform. Within each version block, drops empty
// lists and h3 sections with no content before the next h2/h3 (or the end of
// the block), along with whitespace-only paragraphs that trail them. Runs after
// every transform that moves or drops blocks, so it sees which lists meet.

import { List, Mdast, Root } from "@effected/markdown";

import type { RootChild } from "../utils/blocks.js";
import { getVersionBlocks, isHeadingOfDepth } from "../utils/blocks.js";
import type { ChangelogTransform } from "./types.js";

/**
 * Join bullet lists that stand side by side into one.
 *
 * @remarks
 * Changesets that share a section each bring a list. Markdown keeps two lists in a row apart only by their markers, so
 * the emitter would write the second with `*`. Numbered lists stay apart: joining them would renumber the second.
 *
 * @internal
 */
function joinBulletLists(children: readonly RootChild[]): RootChild[] {
	const joined: RootChild[] = [];
	for (const node of children) {
		const last = joined.at(-1);
		if (last?.type === "list" && node.type === "list" && !last.ordered && !node.ordered) {
			const spread = last.spread === true || node.spread === true;
			joined[joined.length - 1] = new List({ ...last, spread, children: [...last.children, ...node.children] });
		} else {
			joined.push(node);
		}
	}
	return joined;
}

/**
 * Remove empty h3 sections and empty lists from each version block, then join the bullet lists that meet.
 *
 * @param root - The changelog tree
 * @returns The normalized tree
 *
 * @internal
 */
export const normalizeFormat: ChangelogTransform = (root) => {
	const children: RootChild[] = [...root.children];
	const indicesToRemove = new Set<number>();

	for (const block of getVersionBlocks(children)) {
		for (let i = block.startIndex; i < block.endIndex; i++) {
			const node = children[i];

			if (node.type === "list" && node.children.length === 0) {
				indicesToRemove.add(i);
				continue;
			}

			if (!isHeadingOfDepth(node, [3])) continue;

			let hasContent = false;
			for (let j = i + 1; j < block.endIndex; j++) {
				const next = children[j];

				// Skip whitespace-only paragraphs
				if (next.type === "paragraph" && Mdast.toText(next).trim() === "") {
					indicesToRemove.add(j);
					continue;
				}

				// A heading next means this section is empty
				if (isHeadingOfDepth(next, [2, 3])) break;

				// Reference definitions belong to the version block (issueLinkRefs
				// appends them at its end), not to the section they trail
				if (next.type === "definition") continue;

				hasContent = true;
				break;
			}

			if (!hasContent) indicesToRemove.add(i);
		}
	}

	return new Root({ ...root, children: joinBulletLists(children.filter((_, i) => !indicesToRemove.has(i))) });
};
