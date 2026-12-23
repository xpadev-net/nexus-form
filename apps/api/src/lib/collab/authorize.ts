import { Hono } from "hono";
import { withDualFormAuth } from "../dual-auth";

const granted = () => new Response(null, { status: 204 });

// HTTP と同じ認証・権限判定を通すための内部ルート。
// 書き込みスコープはメソッドから決まるため、編集は PUT で確認する。
const app = new Hono()
  .get("/:id", withDualFormAuth("VIEWER"), granted)
  .put("/:id", withDualFormAuth("EDITOR"), granted);

export type CollabAccess = "edit" | "view" | "none";

export async function resolveCollabAccess(
  formId: string,
  requestHeaders: Headers,
  token: string,
): Promise<CollabAccess> {
  const headers = new Headers();
  const cookie = requestHeaders.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  if (token) headers.set("authorization", `Bearer ${token}`);

  const path = `/${encodeURIComponent(formId)}`;
  for (const [method, access] of [
    ["PUT", "edit"],
    ["GET", "view"],
  ] as const) {
    const response = await app.request(path, { method, headers });
    if (response.status === 204) return access;
  }
  return "none";
}
