import { ElementApi, type Path } from "platejs";
import { createPlatePlugin } from "platejs/react";

/**
 * Splitting, duplicating or pasting a block copies its merge ID. Give the copy
 * a new random ID at once: it then stays the same across saves, and blocks that
 * different people create never share one.
 */
const UniqueNodeIdPlugin = createPlatePlugin({
  key: "uniqueNodeId",
}).overrideEditor(({ editor, tf: { normalizeNode } }) => ({
  transforms: {
    normalizeNode(entry, options) {
      if (entry[1].length === 0) {
        const usedIds = new Set<unknown>();

        editor.children.forEach((block, index) => {
          if (typeof block.nodeId !== "string") return;
          if (!usedIds.has(block.nodeId)) {
            usedIds.add(block.nodeId);
            return;
          }

          const nodeId = crypto.randomUUID();
          let path: Path = [index];
          let node: unknown = block;
          // A quote and its first block stand for the same block.
          while (ElementApi.isElement(node)) {
            if (node.nodeId !== undefined || path.length === 1) {
              editor.tf.setNodes({ nodeId }, { at: path });
            }
            node = node.type === "blockquote" ? node.children[0] : undefined;
            path = [...path, 0];
          }
        });
      }

      normalizeNode(entry, options);
    },
  },
}));

export const UniqueNodeIdKit = [UniqueNodeIdPlugin];
