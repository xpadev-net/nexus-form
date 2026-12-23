import { describe, expect, it, vi } from "vitest";

const { roles } = vi.hoisted(() => ({ roles: new Map<string, string>() }));

vi.mock("../../dual-auth", () => ({
  withDualFormAuth:
    (required: string) =>
    async (
      c: { req: { header: (name: string) => string | undefined } },
      next: () => Promise<void>,
    ) => {
      const role = roles.get(c.req.header("authorization") ?? "");
      if (role === "EDITOR" || role === required) return next();
      return new Response(null, { status: 403 });
    },
}));

import { resolveCollabAccess } from "../authorize";

describe("resolveCollabAccess", () => {
  it("maps the form role to the connection access", async () => {
    roles.set("Bearer editor", "EDITOR");
    roles.set("Bearer viewer", "VIEWER");
    const access = (token: string) =>
      resolveCollabAccess("form-1", new Headers(), token);

    await expect(access("editor")).resolves.toBe("edit");
    await expect(access("viewer")).resolves.toBe("view");
    await expect(access("unknown")).resolves.toBe("none");
  });
});
