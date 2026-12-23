// 依存を持たないモジュール。権限剥奪の処理から同期サーバーや DB を読み込まずに使う。
export const COLLAB_REVOKED_CHANNEL = "collab:access-revoked";

let close: ((formId: string) => void) | undefined;

export function registerCollabCloser(
  closer: ((formId: string) => void) | undefined,
): void {
  close = closer;
}

/** 権限が変わったフォームの接続を切り、再接続時に認証し直させる */
export function closeCollabConnections(formId: string): void {
  close?.(formId);
}
