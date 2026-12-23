import { describe, expect, it, vi } from "vitest";
import type { CollabAccess } from "../authorize";
import { revalidateConnections } from "../revalidate";

const connection = (token: string) => ({
  context: { headers: new Headers(), token, access: "edit" as CollabAccess },
  close: vi.fn(),
});

describe("revalidateConnections", () => {
  it("closes only the connections whose access has changed", async () => {
    const kept = connection("valid");
    const expired = connection("expired");
    const downgraded = connection("viewer");
    const accessByToken: Record<string, CollabAccess> = {
      valid: "edit",
      expired: "none",
      viewer: "view",
    };

    await revalidateConnections(
      [{ name: "form-1", getConnections: () => [kept, expired, downgraded] }],
      async (_formId, _headers, token) => accessByToken[token] ?? "none",
    );

    expect(kept.close).not.toHaveBeenCalled();
    expect(expired.close).toHaveBeenCalled();
    expect(downgraded.close).toHaveBeenCalled();
  });
});
