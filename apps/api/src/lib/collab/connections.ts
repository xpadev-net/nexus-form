// 依存を持たないモジュール。権限剥奪の処理から同期サーバーや DB を読み込まずに使う。
export const COLLAB_REVOKED_CHANNEL = "collab:access-revoked";

export interface CollabHandlers {
  close: (formId: string) => void;
  flush: (formId: string) => Promise<void>;
}

let handlers: CollabHandlers | undefined;

export function registerCollabHandlers(next: CollabHandlers | undefined): void {
  handlers = next;
}

/** 権限が変わったフォームの接続を切り、再接続時に認証し直させる */
export function closeCollabConnections(formId: string): void {
  handlers?.close(formId);
}

/** 本文を読む操作の前に、編集中の未保存の変更を書き出す */
export async function flushCollabDocument(formId: string): Promise<void> {
  await handlers?.flush(formId);
}
