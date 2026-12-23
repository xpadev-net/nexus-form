import { isDeepStrictEqual } from "node:util";
import { ensureNodeIds, validatePlateContent } from "@nexus-form/shared";
import { removeNestedQuestionsFromPlateContent } from "@nexus-form/shared/plate-content";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import * as Y from "yjs";

/** @platejs/yjs が本文を置く共有型の名前 */
const CONTENT_KEY = "content";
const MAX_PLATE_CONTENT_BYTES = 5 * 1024 * 1024;
const MAX_STATE_BYTES = 20 * 1024 * 1024;

export interface ContentRow {
  plateContent: string | null;
  plateContentVersion: number;
}

export interface CollabState {
  state: Buffer;
  contentVersion: number;
}

export interface Reconciled extends CollabState {
  /** 本文を書き戻す必要がある場合だけ入る */
  plateContent?: string;
}

export interface Rejected {
  rejected: true;
}

function parseNodes(plateContent: string | null): unknown[] {
  if (!plateContent) return [];
  const parsed: unknown = JSON.parse(plateContent);
  if (!validatePlateContent(parsed)) {
    throw new Error("Stored plateContent is not valid Plate content");
  }
  ensureNodeIds(parsed);
  return parsed;
}

export function readContent(doc: Y.Doc): unknown[] {
  return yTextToSlateElement(doc.get(CONTENT_KEY, Y.XmlText)).children;
}

/** 履歴を残したまま本文を差し替える(古いクライアントが再接続しても重複しない) */
function replaceContent(doc: Y.Doc, plateContent: string | null): void {
  const parsed = parseNodes(plateContent);
  // 空のドキュメントはエディタで入力できないため、段落を 1 つ置く
  const nodes = parsed.length
    ? parsed
    : [{ type: "p", children: [{ text: "" }] }];
  // ID がないと保存のたびに採番され、変更がなくてもバージョンが進む
  ensureNodeIds(nodes);
  const text = doc.get(CONTENT_KEY, Y.XmlText);
  doc.transact(() => {
    if (text.length > 0) text.delete(0, text.length);
    // parseNodes が Plate の要素であることを検証している
    text.applyDelta(
      slateNodesToInsertDelta(
        nodes as Parameters<typeof slateNodesToInsertDelta>[0],
      ),
    );
  });
}

const encode = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc));

/** 保存済みの状態を読み込み、本文が別経路で更新されていれば取り込む */
export function loadDocument(
  doc: Y.Doc,
  row: ContentRow,
  stored: CollabState | undefined,
): CollabState {
  if (stored) Y.applyUpdate(doc, stored.state);
  if (!stored || stored.contentVersion !== row.plateContentVersion) {
    replaceContent(doc, row.plateContent);
  }
  return { state: encode(doc), contentVersion: row.plateContentVersion };
}

function isSameContent(plateContent: string | null, nodes: unknown[]) {
  return (
    plateContent !== null && isDeepStrictEqual(JSON.parse(plateContent), nodes)
  );
}

/**
 * 編集中のドキュメントを保存する。
 * 復元や API 経由の更新があった場合はそちらを優先し、ドキュメントへ反映する。
 * 上限を超えたドキュメントは保存しない。
 */
export function storeDocument(
  doc: Y.Doc,
  row: ContentRow,
  stored: CollabState | undefined,
): Reconciled | Rejected {
  // 他のインスタンスが保存した変更(本文の差し替えを含む)を先に取り込む
  if (stored) Y.applyUpdate(doc, stored.state);
  if (stored?.contentVersion !== row.plateContentVersion) {
    replaceContent(doc, row.plateContent);
    return { state: encode(doc), contentVersion: row.plateContentVersion };
  }

  // 貼り付けなどで入れ子になった質問は、保存する本文から取り除く
  const nodes = removeNestedQuestionsFromPlateContent(readContent(doc));
  ensureNodeIds(nodes);
  const plateContent = JSON.stringify(nodes);
  const state = encode(doc);
  if (
    state.byteLength > MAX_STATE_BYTES ||
    Buffer.byteLength(plateContent) > MAX_PLATE_CONTENT_BYTES
  ) {
    return { rejected: true };
  }
  if (isSameContent(row.plateContent, nodes) || !validatePlateContent(nodes)) {
    return { state, contentVersion: row.plateContentVersion };
  }
  return {
    state,
    contentVersion: row.plateContentVersion + 1,
    plateContent,
  };
}
