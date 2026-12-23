import { db, form, formCollabState } from "@nexus-form/database";
import { eq } from "drizzle-orm";
import type * as Y from "yjs";
import { loadDocument, type Reconciled, storeDocument } from "./document";

/**
 * 本文と Yjs の状態を、Form の行ロックの下でまとめて読み書きする。
 * @returns 本文を更新した場合はその新しいバージョン
 */
export async function syncCollabDocument(
  formId: string,
  doc: Y.Doc,
  mode: "load" | "store",
): Promise<number | undefined> {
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

    const next: Reconciled =
      mode === "load"
        ? loadDocument(doc, row, stored)
        : storeDocument(doc, row, stored);

    const values = {
      state: next.state,
      contentVersion: next.contentVersion,
    };
    await tx
      .insert(formCollabState)
      .values({ formId, ...values })
      .onDuplicateKeyUpdate({ set: values });

    if (next.plateContent === undefined) {
      return undefined;
    }
    await tx
      .update(form)
      .set({
        plateContent: next.plateContent,
        plateContentVersion: next.contentVersion,
      })
      .where(eq(form.id, formId));
    return next.contentVersion;
  });
}
