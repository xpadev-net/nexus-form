// @vitest-environment jsdom
import { ensureNodeIds } from "@nexus-form/shared";
import { KEYS, type TElement, type Value } from "platejs";
import { createPlateEditor } from "platejs/react";
import { describe, expect, it } from "vitest";
import { sanitizeFormPlateContentForSave } from "@/lib/rich-text";
import { BasicBlocksKit } from "./plugins/basic-blocks-kit";
import { BasicMarksKit } from "./plugins/basic-marks-kit";
import { CodeBlockKit } from "./plugins/code-block-kit";
import { LinkKit } from "./plugins/link-kit";
import { UniqueNodeIdKit } from "./plugins/unique-node-id-kit";
import { syncNodeIds } from "./sync-node-ids";
import { insertBlock, setBlockType, setBlockTypeAtPaths } from "./transforms";

const paragraph = (text: string): TElement => ({
  type: "p",
  children: [{ text }],
});

function createEditor(value: Value = [paragraph("")]) {
  const editor = createPlateEditor({
    plugins: [
      ...BasicBlocksKit,
      ...BasicMarksKit,
      ...CodeBlockKit,
      ...LinkKit,
      ...UniqueNodeIdKit,
    ],
    value,
  });
  const end = editor.api.end([]);
  if (end) editor.tf.select(end);
  return editor;
}

function type(editor: ReturnType<typeof createEditor>, text: string) {
  for (const character of text) editor.tf.insertText(character);
}

describe("markdown shortcuts", () => {
  it.each([
    ["# ", "h1"],
    ["### ", "h3"],
    ["###### ", "h6"],
    ["> ", "blockquote"],
    ["```", "code_block"],
    ["---", "hr"],
  ])("turns %j into a %s block", (input, expected) => {
    const editor = createEditor();
    type(editor, input);
    expect(editor.children[0]?.type).toBe(expected);
  });

  it.each([
    ["**x**", "bold"],
    ["*x*", "italic"],
    ["_x_", "italic"],
    ["__x__", "underline"],
    ["~~x~~", "strikethrough"],
    ["`x`", "code"],
    ["^x^", "superscript"],
    ["~x~", "subscript"],
    ["==x==", "highlight"],
  ])("turns %j into %s text", (input, mark) => {
    const editor = createEditor();
    type(editor, input);
    expect(editor.children[0]?.children).toContainEqual({
      text: "x",
      [mark]: true,
    });
  });
});

describe("automatic links", () => {
  it("links a URL when followed by a space", () => {
    const editor = createEditor();
    type(editor, "https://example.com ");
    expect(editor.children[0]?.children).toContainEqual(
      expect.objectContaining({ type: "a", url: "https://example.com" }),
    );
  });
});

describe("blockquotes", () => {
  const quote = (...children: TElement[]): TElement => ({
    type: KEYS.blockquote,
    children,
  });
  const shape = (editor: ReturnType<typeof createEditor>) =>
    editor.children.map((node) => ({
      type: node.type,
      children: node.children.map((child) => child.type ?? child.text),
    }));

  it("wraps text stored in the legacy flat shape", () => {
    const editor = createEditor([
      { type: KEYS.blockquote, children: [{ text: "legacy" }] },
    ]);
    editor.tf.normalize({ force: true });
    expect(shape(editor)).toEqual([{ type: "blockquote", children: ["p"] }]);
    expect(editor.api.string([])).toBe("legacy");
  });

  it("inserts a quote holding an editable paragraph", () => {
    const editor = createEditor();
    insertBlock(editor, KEYS.blockquote);
    expect(shape(editor)).toEqual([{ type: "blockquote", children: ["p"] }]);
    type(editor, "quoted");
    expect(editor.api.string([0, 0])).toBe("quoted");
  });

  it("toggles the selected block in and out of a quote", () => {
    const editor = createEditor([paragraph("text")]);
    setBlockType(editor, KEYS.blockquote);
    expect(shape(editor)).toEqual([{ type: "blockquote", children: ["p"] }]);
    setBlockType(editor, KEYS.blockquote);
    expect(shape(editor)).toEqual([{ type: "p", children: ["text"] }]);
  });

  it("wraps the block at a path and leaves existing quotes alone", () => {
    const editor = createEditor([paragraph("a"), paragraph("b")]);
    setBlockType(editor, KEYS.blockquote, { at: [0] });
    setBlockType(editor, KEYS.blockquote, { at: [0] });
    expect(shape(editor)).toEqual([
      { type: "blockquote", children: ["p"] },
      { type: "p", children: ["b"] },
    ]);
  });

  it("applies the new type to each block when a quote is turned into it", () => {
    const editor = createEditor([
      quote(paragraph("a"), paragraph("b")),
      paragraph("c"),
    ]);
    setBlockType(editor, "h2", { at: [0] });
    expect(shape(editor)).toEqual([
      { type: "h2", children: ["a"] },
      { type: "h2", children: ["b"] },
      { type: "p", children: ["c"] },
    ]);
  });

  it("keeps the label structure when a form question becomes a quote", () => {
    const editor = createEditor([
      {
        type: "form_short_text",
        blockId: "q1",
        validation: { type: "short_text" },
        children: [paragraph("label")],
      },
    ]);
    setBlockType(editor, KEYS.blockquote, { at: [0] });
    expect(shape(editor)).toEqual([{ type: "blockquote", children: ["p"] }]);
    expect(editor.children[0]).not.toHaveProperty("blockId");
  });

  it("converts every selected block even when a quote is unwrapped first", () => {
    const editor = createEditor([
      quote(paragraph("a"), paragraph("b")),
      paragraph("c"),
    ]);
    setBlockTypeAtPaths(editor, "h2", [[0], [1]]);
    expect(shape(editor)).toEqual([
      { type: "h2", children: ["a"] },
      { type: "h2", children: ["b"] },
      { type: "h2", children: ["c"] },
    ]);
  });

  it("leaves code lines intact when quoting from inside a code block", () => {
    const value = [
      {
        type: "code_block",
        children: [
          { type: "code_line", children: [{ text: "x" }] },
          { type: "code_line", children: [{ text: "y" }] },
        ],
      },
    ];
    const editor = createEditor(value);
    setBlockType(editor, KEYS.blockquote);
    expect(shape(editor)).toEqual([
      { type: "code_block", children: ["code_line", "code_line"] },
    ]);
  });

  it("does not nest a quote when upserting inside an empty one", () => {
    const editor = createEditor([quote(paragraph(""))]);
    insertBlock(editor, KEYS.blockquote, { upsert: true });
    expect(shape(editor)).toEqual([{ type: "blockquote", children: ["p"] }]);
  });

  // Content reaches the editor through ensureNodeIds, as in the autosave hook.
  const savedQuote = (...children: TElement[]): Value => {
    const value: Value = [{ ...quote(...children), nodeId: "n1" }];
    ensureNodeIds(value);
    return value;
  };

  it("unwraps a saved multi-paragraph quote without touching the next block", () => {
    const editor = createEditor([
      ...savedQuote(paragraph("a"), paragraph("b")),
      paragraph("c"),
    ]);
    setBlockType(editor, "h2", { at: [0] });
    expect(shape(editor)).toEqual([
      { type: "h2", children: ["a"] },
      { type: "h2", children: ["b"] },
      { type: "p", children: ["c"] },
    ]);
    expect(editor.children[0]).toMatchObject({ nodeId: "n1" });
  });

  it.each([
    [
      "the quote toggle",
      (editor: ReturnType<typeof createEditor>) =>
        setBlockType(editor, KEYS.blockquote),
    ],
    [
      "backspace at its start",
      (editor: ReturnType<typeof createEditor>) => {
        editor.tf.select({ path: [0, 0, 0], offset: 0 });
        editor.tf.deleteBackward("character");
      },
    ],
    [
      "turning it into a heading",
      (editor: ReturnType<typeof createEditor>) => setBlockType(editor, "h2"),
    ],
    [
      "the block menu",
      (editor: ReturnType<typeof createEditor>) =>
        setBlockTypeAtPaths(editor, "h2", [[0]]),
    ],
  ])("keeps the merge ID when a quote is removed by %s", (_, remove) => {
    const editor = createEditor(savedQuote(paragraph("a")));
    remove(editor);
    expect(editor.children[0]?.type).not.toBe("blockquote");
    expect(editor.children[0]).toMatchObject({ nodeId: "n1" });
  });

  it("turns the whole quote around the cursor into the chosen type", () => {
    const editor = createEditor([
      quote(paragraph("a"), paragraph("b")),
      paragraph("c"),
    ]);
    editor.tf.select({ path: [0, 0, 0], offset: 0 });
    setBlockType(editor, "h2");
    expect(shape(editor)).toEqual([
      { type: "h2", children: ["a"] },
      { type: "h2", children: ["b"] },
      { type: "p", children: ["c"] },
    ]);
  });

  it.each([
    [
      "the toolbar",
      (editor: ReturnType<typeof createEditor>) => setBlockType(editor, "h2"),
      "h2",
    ],
    [
      "the block menu",
      (editor: ReturnType<typeof createEditor>) =>
        setBlockTypeAtPaths(editor, "h2", [[0]]),
      "h2",
    ],
    [
      "the quote toggle",
      (editor: ReturnType<typeof createEditor>) =>
        setBlockType(editor, KEYS.blockquote),
      "p",
    ],
    [
      "backspace at its start",
      (editor: ReturnType<typeof createEditor>) => {
        editor.tf.select({ path: [0, 0], offset: 0 });
        editor.tf.deleteBackward("character");
      },
      "p",
    ],
  ])("keeps the text of a legacy quote converted by %s", (_, convert, result) => {
    const editor = createEditor([
      { type: KEYS.blockquote, children: [{ text: "legacy" }] },
    ]);
    convert(editor);
    expect(shape(editor)).toEqual([{ type: result, children: ["legacy"] }]);
  });

  it("keeps the cursor in place when a quote is converted", () => {
    const editor = createEditor([quote(paragraph("ab"), paragraph("cd"))]);
    editor.tf.select({ path: [0, 0, 0], offset: 1 });
    setBlockType(editor, "h2");
    type(editor, "X");
    expect(shape(editor)).toEqual([
      { type: "h2", children: ["aXb"] },
      { type: "h2", children: ["cd"] },
    ]);
  });

  const legacy = (text: string): TElement => ({
    type: KEYS.blockquote,
    children: [{ text }],
  });

  it.each([
    ["a paragraph and a legacy quote", [paragraph("a"), legacy("b")]],
    ["two legacy quotes", [legacy("a"), legacy("b")]],
    ["a quote and a legacy quote", [quote(paragraph("a")), legacy("b")]],
  ])("keeps the text when toggling the quote over %s", (_, value) => {
    const editor = createEditor(value);
    editor.tf.select({
      anchor: editor.api.start([]) ?? { path: [0, 0], offset: 0 },
      focus: editor.api.end([]) ?? { path: [1, 0], offset: 1 },
    });
    setBlockType(editor, KEYS.blockquote);
    expect(editor.api.string([])).toBe("ab");
  });

  it("gives a split block a random ID that survives saving", () => {
    const editor = createEditor([{ ...paragraph("ab"), nodeId: "n1" }]);
    editor.tf.select({ path: [0, 0], offset: 1 });
    editor.tf.insertBreak();
    const [first, second] = editor.children;
    expect(first?.nodeId).toBe("n1");
    expect(second?.nodeId).toEqual(expect.any(String));
    expect(second?.nodeId).not.toMatch(/^n1/);
  });

  it("gives a duplicated quote and its block the same new ID", () => {
    const editor = createEditor(savedQuote(paragraph("a")));
    editor.tf.insertNodes(structuredClone(editor.children[0] as TElement), {
      at: [1],
    });
    const [first, copy] = editor.children;
    expect(first?.nodeId).toBe("n1");
    expect(copy?.nodeId).not.toBe("n1");
    expect(copy?.children[0]).toMatchObject({ nodeId: copy?.nodeId });
  });

  it("applies new IDs only to the matching blocks around nested questions", () => {
    const question = (...children: TElement[]): TElement => ({
      type: "form_short_text",
      children,
    });
    const editor = createEditor([
      question(question(paragraph("a"), paragraph("b")), paragraph("c")),
    ]);
    const saved = sanitizeFormPlateContentForSave(
      structuredClone(editor.children),
    ) as Value;
    ensureNodeIds(saved);
    expect(syncNodeIds(editor, saved)).toBe(true);
    expect(editor.children[0]?.nodeId).toBe(saved[0]?.nodeId);
    expect(JSON.stringify(editor.children).match(/nodeId/g)).toHaveLength(1);
  });

  it("takes over new merge IDs while a slash command is open", () => {
    const editor = createEditor([paragraph("ab")]);
    editor.tf.insertNodes(
      { type: KEYS.slashInput, children: [{ text: "" }] },
      { at: [0, 1] },
    );
    const saved = sanitizeFormPlateContentForSave(
      structuredClone(editor.children),
    ) as Value;
    ensureNodeIds(saved);
    expect(syncNodeIds(editor, saved)).toBe(true);
    expect(editor.children[0]?.nodeId).toBe(saved[0]?.nodeId);
  });

  it("takes over new merge IDs without moving the cursor", () => {
    const editor = createEditor([quote(paragraph("ab"))]);
    editor.tf.select({ path: [0, 0, 0], offset: 1 });
    const saved: Value = structuredClone(editor.children);
    ensureNodeIds(saved);
    expect(syncNodeIds(editor, saved)).toBe(true);
    expect(editor.children).toEqual(saved);
    expect(editor.selection?.anchor).toEqual({ path: [0, 0, 0], offset: 1 });
    expect(syncNodeIds(editor, [paragraph("other")])).toBe(false);
  });

  it("removes nested quotes when a quote is turned into another type", () => {
    const editor = createEditor([
      quote(quote(paragraph("a"), paragraph("b"))),
      paragraph("c"),
    ]);
    setBlockTypeAtPaths(editor, "h2", [[0], [1]]);
    expect(shape(editor)).toEqual([
      { type: "h2", children: ["a"] },
      { type: "h2", children: ["b"] },
      { type: "h2", children: ["c"] },
    ]);
  });

  it("converts a quote once when blocks inside it are selected", () => {
    const editor = createEditor([quote(paragraph("a"), paragraph("b"))]);
    setBlockTypeAtPaths(editor, "h2", [
      [0, 0],
      [0, 1],
    ]);
    expect(shape(editor)).toEqual([
      { type: "h2", children: ["a"] },
      { type: "h2", children: ["b"] },
    ]);
  });

  it("does not nest quotes when a quoted block is turned into a quote", () => {
    const editor = createEditor([quote(paragraph("a"))]);
    setBlockTypeAtPaths(editor, KEYS.blockquote, [[0, 0]]);
    expect(shape(editor)).toEqual([{ type: "blockquote", children: ["p"] }]);
  });

  it.each(["# ", "---"])("keeps %j as text inside a code block", (input) => {
    const editor = createEditor([
      {
        type: "code_block",
        children: [{ type: "code_line", children: [{ text: "" }] }],
      },
    ]);
    type(editor, input);
    expect(editor.api.string([])).toBe(input);
  });
});
