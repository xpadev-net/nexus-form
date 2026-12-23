import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { loadDocument, readContent, storeDocument } from "../document";

const content = (text: string) =>
  JSON.stringify([{ type: "p", children: [{ text }], nodeId: "a" }]);

const row = (text: string, plateContentVersion: number) => ({
  plateContent: content(text),
  plateContentVersion,
});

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

    const unchanged = storeDocument(
      doc,
      { plateContent: texts(doc), plateContentVersion: 3 },
      stored,
    );
    expect(unchanged.plateContent).toBeUndefined();

    const edited = storeDocument(doc, row("old", 3), stored);
    expect(edited.contentVersion).toBe(4);
    expect(edited.plateContent).toBe(texts(doc));
  });

  it("prefers content that was written outside the document", () => {
    const doc = new Y.Doc();
    const stored = loadDocument(doc, row("draft", 3), undefined);

    const next = storeDocument(doc, row("restored", 4), stored);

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
});
