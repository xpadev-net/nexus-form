import { ElementApi, KEYS, type Path, type Value } from "platejs";
import type { PlateEditor } from "platejs/react";
import { sanitizeFormPlateContentForSave } from "@/lib/rich-text";

const withoutNodeIds = (value: unknown): string =>
  JSON.stringify(value, (key, child) => (key === "nodeId" ? undefined : child));

/**
 * Takes over `value` by updating only the node IDs, when nothing else differs.
 * Replacing the whole document would drop the cursor, and saved content gets
 * new IDs after ordinary edits such as splitting or quoting a block.
 */
export const syncNodeIds = (editor: PlateEditor, value: Value): boolean => {
  // `value` went through the same sanitizing when it was saved, which turns an
  // open slash command into plain text.
  const current = sanitizeFormPlateContentForSave(editor.children);
  if (withoutNodeIds(current) !== withoutNodeIds(value)) return false;

  // Sanitizing unwraps nested questions, so deeper paths can differ between the
  // two. Merge IDs only matter on top-level blocks and inside their quotes.
  const apply = (node: unknown, at: Path) => {
    const current = editor.api.node(at)?.[0];
    if (!current || !ElementApi.isElement(node)) return;
    if (current.type !== node.type) return;

    if (current.nodeId !== node.nodeId) {
      editor.tf.setNodes({ nodeId: node.nodeId }, { at });
    }
    if (node.type === KEYS.blockquote) apply(node.children[0], [...at, 0]);
  };

  editor.tf.withoutSaving(() => {
    editor.tf.withoutNormalizing(() => {
      value.forEach((node, index) => {
        apply(node, [index]);
      });
    });
  });
  return true;
};
