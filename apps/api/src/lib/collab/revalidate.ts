import type { CollabAccess } from "./authorize";

export interface CollabContext {
  headers: Headers;
  token: string;
  access: CollabAccess;
}

export interface RevalidatableDocument {
  name: string;
  getConnections(): Array<{ context: CollabContext; close(): void }>;
}

/**
 * 接続中の権限を確認し直し、変わった接続を閉じる。
 * 共有リンクやセッションの期限切れは通知されないため、定期的に呼び出す。
 * 閉じられたクライアントは認証し直し、現在の権限を受け取る。
 */
export async function revalidateConnections(
  documents: Iterable<RevalidatableDocument>,
  resolve: (
    formId: string,
    headers: Headers,
    token: string,
  ) => Promise<CollabAccess>,
): Promise<void> {
  for (const document of documents) {
    for (const connection of document.getConnections()) {
      const { headers, token, access } = connection.context;
      if ((await resolve(document.name, headers, token)) !== access) {
        connection.close();
      }
    }
  }
}
