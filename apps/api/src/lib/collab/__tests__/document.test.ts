import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  type CollabState,
  loadDocument,
  type Reconciled,
  type Rejected,
  readContent,
  storeDocument,
} from "../document";

const content = (text: string) =>
  JSON.stringify([{ type: "p", children: [{ text }], nodeId: "a" }]);

const row = (text: string, plateContentVersion: number) => ({
  plateContent: content(text),
  plateContentVersion,
});

function saved(result: Reconciled | Rejected): Reconciled {
  if ("rejected" in result) throw new Error("rejected");
  return result;
}

const store = (
  doc: Y.Doc,
  current: Parameters<typeof storeDocument>[1],
  stored: CollabState,
) => saved(storeDocument(doc, current, stored));

const texts = (doc: Y.Doc) => JSON.stringify(readContent(doc));

describe("collab document", () => {
  it("seeds a new document from the stored content", () => {
    const doc = new Y.Doc();

    const next = loadDocument(doc, row("hello", 3), undefined);

    expect(next.contentVersion).toBe(3);
    expect(readContent(doc)).toEqual(JSON.parse(content("hello")));
  });

  it("writes content back only when it changed", () => {
    const doc = new Y.Doc();
    const stored = loadDocument(doc, row("hello", 3), undefined);

    const unchanged = store(
      doc,
      { plateContent: texts(doc), plateContentVersion: 3 },
      stored,
    );
    expect(unchanged.plateContent).toBeUndefined();

    const edited = store(doc, row("old", 3), stored);
    expect(edited.contentVersion).toBe(4);
    expect(edited.plateContent).toBe(texts(doc));
  });

  it("prefers content that was written outside the document", () => {
    const doc = new Y.Doc();
    const stored = loadDocument(doc, row("draft", 3), undefined);

    const next = store(doc, row("restored", 4), stored);

    expect(next).toMatchObject({ contentVersion: 4 });
    expect(next.plateContent).toBeUndefined();
    expect(texts(doc)).toContain("restored");
    expect(texts(doc)).not.toContain("draft");
  });

  it("does not duplicate content when an old client reconnects", () => {
    const client = new Y.Doc();
    const stored = loadDocument(client, row("draft", 3), undefined);

    const server = new Y.Doc();
    loadDocument(server, row("restored", 4), stored);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client));

    expect(readContent(server)).toEqual(JSON.parse(content("restored")));
  });

  it("does not restore twice or revert it on another instance", () => {
    const first = new Y.Doc();
    const stored = loadDocument(first, row("draft", 3), undefined);
    const second = new Y.Doc();
    loadDocument(second, row("draft", 3), stored);

    const restored = store(first, row("restored", 4), stored);
    const next = store(second, row("restored", 4), restored);

    expect(next.plateContent).toBeUndefined();
    expect(readContent(second)).toEqual(JSON.parse(content("restored")));
  });

  it("rejects a document over the size limit", () => {
    const doc = new Y.Doc();
    const stored = loadDocument(doc, row("hello", 3), undefined);
    doc.getText("other").insert(0, "x".repeat(21 * 1024 * 1024));

    expect(storeDocument(doc, row("hello", 3), stored)).toEqual({
      rejected: true,
    });
  });

  it("gives an empty form a paragraph to type into", () => {
    const doc = new Y.Doc();

    loadDocument(
      doc,
      { plateContent: null, plateContentVersion: 0 },
      undefined,
    );

    expect(readContent(doc)).toEqual([
      { type: "p", nodeId: expect.any(String), children: [{ text: "" }] },
    ]);
  });
});
