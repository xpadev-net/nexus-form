import { db, form, formCollabState } from "@nexus-form/database";
import { and, eq, inArray, ne } from "drizzle-orm";
import type * as Y from "yjs";
import {
  loadDocument,
  type Reconciled,
  type Rejected,
  storeDocument,
} from "./document";

export interface SyncResult {
  /** 本文を更新した場合の新しいバージョン */
  version?: number;
  rejected?: boolean;
}

/** 復元などで、本文が共同編集を経由せず更新されたフォームを返す */
export async function findOutdatedDocuments(
  formIds: string[],
): Promise<string[]> {
  if (formIds.length === 0) return [];
  const rows = await db
    .select({ formId: formCollabState.formId })
    .from(formCollabState)
    .innerJoin(form, eq(form.id, formCollabState.formId))
    .where(
      and(
        inArray(formCollabState.formId, formIds),
        ne(form.plateContentVersion, formCollabState.contentVersion),
      ),
    );
  return rows.map((row) => row.formId);
}

/**
 * 本文と Yjs の状態を、Form の行ロックの下でまとめて読み書きする。
 */
export async function syncCollabDocument(
  formId: string,
  doc: Y.Doc,
  mode: "load" | "store",
): Promise<SyncResult> {
  return await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        plateContent: form.plateContent,
        plateContentVersion: form.plateContentVersion,
      })
      .from(form)
      .where(eq(form.id, formId))
      .for("update");
    if (!row) throw new Error(`Form not found: ${formId}`);

    const [stored] = await tx
      .select({
        state: formCollabState.state,
        contentVersion: formCollabState.contentVersion,
      })
      .from(formCollabState)
      .where(eq(formCollabState.formId, formId));

    const next: Reconciled | Rejected =
      mode === "load"
        ? loadDocument(doc, row, stored)
        : storeDocument(doc, row, stored);
    if ("rejected" in next) return { rejected: true };

    const values = {
      state: next.state,
      contentVersion: next.contentVersion,
    };
    await tx
      .insert(formCollabState)
      .values({ formId, ...values })
      .onDuplicateKeyUpdate({ set: values });

    if (next.plateContent === undefined) return {};
    await tx
      .update(form)
      .set({
        plateContent: next.plateContent,
        plateContentVersion: next.contentVersion,
      })
      .where(eq(form.id, formId));
    return { version: next.contentVersion };
  });
}
