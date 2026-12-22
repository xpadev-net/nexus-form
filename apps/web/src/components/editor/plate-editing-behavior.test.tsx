// @vitest-environment jsdom
import { KEYS, type TElement, type Value } from "platejs";
import { createPlateEditor } from "platejs/react";
import { describe, expect, it } from "vitest";
import { BasicBlocksKit } from "./plugins/basic-blocks-kit";
import { BasicMarksKit } from "./plugins/basic-marks-kit";
import { CodeBlockKit } from "./plugins/code-block-kit";
import { LinkKit } from "./plugins/link-kit";
import { insertBlock, setBlockType } from "./transforms";

const paragraph = (text: string): TElement => ({
  type: "p",
  children: [{ text }],
});

function createEditor(value: Value = [paragraph("")]) {
  const editor = createPlateEditor({
    plugins: [...BasicBlocksKit, ...BasicMarksKit, ...CodeBlockKit, ...LinkKit],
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
});
