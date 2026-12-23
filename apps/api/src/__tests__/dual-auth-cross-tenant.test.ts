import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../load-env", () => ({}));

const tokenMocks = vi.hoisted(() => ({
  validateApiToken: vi.fn(),
  validateApiTokenForForm: vi.fn(),
  validateApiTokenWithScopes: vi.fn(),
}));

vi.mock("@nexus-form/database", () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([]),
  },
  user: {},
  session: {},
  account: {},
  verificationToken: {},
  form: {},
}));

vi.mock("@nexus-form/database/schema", () => ({
  apiToken: {},
  form: {},
  formPermission: {},
  formShareLink: {
    expiresAt: "formShareLink.expiresAt",
    formId: "formShareLink.formId",
    id: "formShareLink.id",
    isActive: "formShareLink.isActive",
    role: "formShareLink.role",
    token: "formShareLink.token",
  },
}));

vi.mock("better-auth", () => ({
  betterAuth: () => ({
    handler: vi.fn(),
    api: { getSession: vi.fn().mockResolvedValue(null) },
  }),
}));

vi.mock("better-auth/adapters/drizzle", () => ({ drizzleAdapter: vi.fn() }));

vi.mock("ioredis", () => {
  const RedisMock = vi.fn().mockImplementation(() => ({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    del: vi.fn().mockResolvedValue(1),
    disconnect: vi.fn(),
    quit: vi.fn(),
  }));
  return { default: RedisMock, Redis: RedisMock };
});

vi.mock("pino", () => {
  const logger = {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };
  return { default: vi.fn(() => logger) };
});

vi.mock("drizzle-orm", () => ({
  eq: vi.fn(),
  and: vi.fn(),
  desc: vi.fn(),
  count: vi.fn(),
  or: vi.fn(),
  sql: vi.fn(),
}));

vi.mock("../lib/tokens", () => {
  class SuspendedTokenOwnerError extends Error {
    static readonly MESSAGE = "Your account has been suspended";
  }

  class NonAdminTokenOwnerError extends Error {
    static readonly MESSAGE = "Admin scope requires an active admin owner";
  }

  return {
    validateApiToken: tokenMocks.validateApiToken,
    validateApiTokenForForm: tokenMocks.validateApiTokenForForm,
    validateApiTokenWithScopes: tokenMocks.validateApiTokenWithScopes,
    SuspendedTokenOwnerError,
    NonAdminTokenOwnerError,
  };
});

import type { DualAuthContext } from "../lib/dual-auth";
import {
  authenticateDualForForm,
  checkFormAccess,
  checkFormPermissionLevel,
} from "../lib/dual-auth";
import { FormNotFoundError } from "../lib/errors/form-errors";

const FORM_ID = "form-xyz";
const OWNER_ID = "owner-user-id";
const OTHER_USER_ID = "other-user-id";

function createBearerContext(
  token: string,
  query: Record<string, string> = {},
) {
  return {
    req: {
      header: (name: string) =>
        name.toLowerCase() === "authorization" ? `Bearer ${token}` : undefined,
      method: "GET",
      query: (name: string) => query[name],
      url: `http://localhost/api/forms/${FORM_ID}`,
    },
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status,
      }),
  };
}

function createQueryContext(
  query: Record<string, string>,
  url = `http://localhost/api/forms/${FORM_ID}/responses/events`,
) {
  return {
    req: {
      header: () => undefined,
      method: "GET",
      query: (name: string) => query[name],
      url,
    },
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status,
      }),
  };
}

function mockDbCall(dbRaw: unknown, results: unknown[][]) {
  const db = dbRaw as { select: ReturnType<typeof vi.fn> };
  let callIdx = 0;
  db.select.mockImplementation(() => ({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockImplementation(() => {
          const result = results[callIdx] ?? [];
          callIdx++;
          return Promise.resolve(result);
        }),
      }),
    }),
  }));
}

describe("C-1: api_token cross-tenant access prevention in checkFormPermissionLevel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("throws when user-scoped token user has no permission on the form", async () => {
    const { db } = await import("@nexus-form/database");
    // form lookup → OWNER_ID owns it; formPermission → empty
    mockDbCall(db, [[{ id: FORM_ID, creatorId: OWNER_ID }], []]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
      // no form_ids, no share_link_id → user-scoped token
    };

    await expect(
      checkFormPermissionLevel(ctx, FORM_ID, "VIEWER"),
    ).rejects.toThrow();
  });

  it("allows user-scoped token when user is the form creator", async () => {
    const { db } = await import("@nexus-form/database");
    // Form is owned by OTHER_USER_ID (the token's user)
    mockDbCall(db, [[{ id: FORM_ID, creatorId: OTHER_USER_ID }]]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["admin"],
    };

    await expect(
      checkFormPermissionLevel(ctx, FORM_ID, "OWNER"),
    ).resolves.toBeUndefined();
  });

  it("allows user-scoped token with EDITOR formPermission when VIEWER required", async () => {
    const { db } = await import("@nexus-form/database");
    // Form owned by OWNER_ID; OTHER_USER_ID has EDITOR permission
    mockDbCall(db, [
      [{ id: FORM_ID, creatorId: OWNER_ID }],
      [{ role: "EDITOR" }],
    ]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
    };

    await expect(
      checkFormPermissionLevel(ctx, FORM_ID, "VIEWER"),
    ).resolves.toBeUndefined();
  });

  it("throws when user-scoped token with EDITOR permission requests OWNER access", async () => {
    const { db } = await import("@nexus-form/database");
    // Form owned by OWNER_ID; OTHER_USER_ID has EDITOR permission
    mockDbCall(db, [
      [{ id: FORM_ID, creatorId: OWNER_ID }],
      [{ role: "EDITOR" }],
    ]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["admin"],
    };

    await expect(
      checkFormPermissionLevel(ctx, FORM_ID, "OWNER"),
    ).rejects.toThrow();
  });

  it("throws FormNotFoundError when the form does not exist", async () => {
    const { db } = await import("@nexus-form/database");
    mockDbCall(db, [[]]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
    };

    await expect(
      checkFormPermissionLevel(ctx, FORM_ID, "VIEWER"),
    ).rejects.toThrow(FormNotFoundError);
  });

  it("throws when form_ids restriction excludes the requested form", async () => {
    const { db } = await import("@nexus-form/database");
    mockDbCall(db, [[{ id: FORM_ID, creatorId: OWNER_ID }]]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
      form_ids: ["different-form-id"],
    };

    await expect(
      checkFormPermissionLevel(ctx, FORM_ID, "VIEWER"),
    ).rejects.toThrow();
  });

  it("R26-M3 S15 authenticates a read API token only for its scoped response form", async () => {
    const { db } = await import("@nexus-form/database");
    mockDbCall(db, [[{ id: FORM_ID, creatorId: OTHER_USER_ID }]]);
    tokenMocks.validateApiTokenForForm.mockResolvedValueOnce({
      user_id: OTHER_USER_ID,
      token_id: "r26-m3-read-token",
      scopes: ["read"],
      form_ids: [FORM_ID],
    });

    const authResult = await authenticateDualForForm(
      createBearerContext("ct_r26_m3_read") as never,
      FORM_ID,
      ["read"],
    );

    expect(tokenMocks.validateApiTokenForForm).toHaveBeenCalledWith(
      "ct_r26_m3_read",
      FORM_ID,
      expect.objectContaining({ rejectAdminOwnerMismatch: false }),
    );
    if ("error" in authResult) {
      throw new Error("Expected API token authentication to succeed");
    }
    expect(authResult).toMatchObject({
      context: {
        auth_type: "api_token",
        form_ids: [FORM_ID],
        scopes: ["read"],
        user_id: OTHER_USER_ID,
      },
    });

    await expect(
      checkFormPermissionLevel(authResult.context, FORM_ID, "EDITOR"),
    ).resolves.toBeUndefined();
  });

  it("R26-M3 S15 rejects an out-of-scope read API token before response form permission checks", async () => {
    const { db } = await import("@nexus-form/database");
    const outOfScopeFormId = "out-of-scope-form";
    mockDbCall(db, [[{ id: outOfScopeFormId, creatorId: OTHER_USER_ID }]]);
    tokenMocks.validateApiTokenForForm.mockResolvedValueOnce(null);

    const authResult = await authenticateDualForForm(
      createBearerContext("ct_r26_m3_read") as never,
      outOfScopeFormId,
      ["read"],
    );

    expect(tokenMocks.validateApiTokenForForm).toHaveBeenCalledWith(
      "ct_r26_m3_read",
      outOfScopeFormId,
      expect.objectContaining({ rejectAdminOwnerMismatch: false }),
    );
    expect(authResult).toMatchObject({ error: true });
    if ("error" in authResult) {
      expect(authResult.response.status).toBe(401);
    }
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });

  it("accepts an EDITOR share-link bearer token for its matching form", async () => {
    const { db } = await import("@nexus-form/database");
    tokenMocks.validateApiTokenForForm.mockResolvedValueOnce(null);
    mockDbCall(db, [
      [
        {
          expiresAt: null,
          formId: FORM_ID,
          id: "share-link-1",
          isActive: true,
          role: "EDITOR",
        },
      ],
    ]);

    const authResult = await authenticateDualForForm(
      createBearerContext("share-token") as never,
      FORM_ID,
      ["write"],
    );

    if ("error" in authResult) {
      throw new Error("Expected share-link token authentication to succeed");
    }
    expect(authResult.context).toMatchObject({
      auth_type: "api_token",
      form_ids: [FORM_ID],
      scopes: ["read", "write"],
      share_link_id: "share-link-1",
      user_id: "share-link:share-link-1",
    });
  });

  it("accepts an EDITOR share-link query token for SSE-style authentication", async () => {
    const { db } = await import("@nexus-form/database");
    mockDbCall(db, [
      [
        {
          expiresAt: null,
          formId: FORM_ID,
          id: "share-link-query",
          isActive: true,
          role: "EDITOR",
        },
      ],
    ]);

    const authResult = await authenticateDualForForm(
      createQueryContext({ shareToken: "share-token-query" }) as never,
      FORM_ID,
      ["write"],
    );

    expect(tokenMocks.validateApiTokenForForm).not.toHaveBeenCalled();
    if ("error" in authResult) {
      throw new Error(
        "Expected share-link query token authentication to succeed",
      );
    }
    expect(authResult.context).toMatchObject({
      auth_type: "api_token",
      form_ids: [FORM_ID],
      scopes: ["read", "write"],
      share_link_id: "share-link-query",
      user_id: "share-link:share-link-query",
    });
  });

  it("does not accept a share-link query token on non-SSE form routes", async () => {
    const authResult = await authenticateDualForForm(
      createQueryContext(
        { shareToken: "share-token-query" },
        `http://localhost/api/forms/${FORM_ID}`,
      ) as never,
      FORM_ID,
      ["write"],
    );

    expect(tokenMocks.validateApiTokenForForm).not.toHaveBeenCalled();
    expect(authResult).toMatchObject({ error: true });
    if ("error" in authResult) {
      expect(authResult.response.status).toBe(401);
    }
  });

  it("rejects an inactive EDITOR share-link bearer token", async () => {
    const { db } = await import("@nexus-form/database");
    tokenMocks.validateApiTokenForForm.mockResolvedValueOnce(null);
    mockDbCall(db, [
      [
        {
          expiresAt: null,
          formId: FORM_ID,
          id: "share-link-inactive",
          isActive: false,
          role: "EDITOR",
        },
      ],
    ]);

    const authResult = await authenticateDualForForm(
      createBearerContext("inactive-share-token") as never,
      FORM_ID,
      ["write"],
    );

    expect(authResult).toMatchObject({ error: true });
    if ("error" in authResult) {
      expect(authResult.response.status).toBe(401);
    }
  });

  it("rejects an expired EDITOR share-link bearer token", async () => {
    const { db } = await import("@nexus-form/database");
    tokenMocks.validateApiTokenForForm.mockResolvedValueOnce(null);
    mockDbCall(db, [
      [
        {
          expiresAt: new Date(Date.now() - 1_000),
          formId: FORM_ID,
          id: "share-link-expired",
          isActive: true,
          role: "EDITOR",
        },
      ],
    ]);

    const authResult = await authenticateDualForForm(
      createBearerContext("expired-share-token") as never,
      FORM_ID,
      ["write"],
    );

    expect(authResult).toMatchObject({ error: true });
    if ("error" in authResult) {
      expect(authResult.response.status).toBe(401);
    }
  });

  it("rejects an EDITOR share-link bearer token for a different form", async () => {
    const { db } = await import("@nexus-form/database");
    tokenMocks.validateApiTokenForForm.mockResolvedValueOnce(null);
    mockDbCall(db, [
      [
        {
          expiresAt: null,
          formId: "different-form",
          id: "share-link-different-form",
          isActive: true,
          role: "EDITOR",
        },
      ],
    ]);

    const authResult = await authenticateDualForForm(
      createBearerContext("different-form-share-token") as never,
      FORM_ID,
      ["write"],
    );

    expect(authResult).toMatchObject({ error: true });
    if ("error" in authResult) {
      expect(authResult.response.status).toBe(401);
    }
  });

  it("rejects a VIEWER share-link bearer token when write scope is required", async () => {
    const { db } = await import("@nexus-form/database");
    tokenMocks.validateApiTokenForForm.mockResolvedValueOnce(null);
    mockDbCall(db, [
      [
        {
          expiresAt: null,
          formId: FORM_ID,
          id: "share-link-viewer",
          isActive: true,
          role: "VIEWER",
        },
      ],
    ]);

    const authResult = await authenticateDualForForm(
      createBearerContext("viewer-share-token") as never,
      FORM_ID,
      ["write"],
    );

    expect(authResult).toMatchObject({ error: true });
    if ("error" in authResult) {
      expect(authResult.response.status).toBe(403);
    }
  });

  it("denies anon token (user_id starts with 'anon:') even when form_ids passes", async () => {
    const { db } = await import("@nexus-form/database");
    mockDbCall(db, [[{ id: FORM_ID, creatorId: OWNER_ID }]]);

    const ctx: DualAuthContext = {
      user_id: "anon:tok-abc",
      auth_type: "api_token",
      token_id: "tok-abc",
      scopes: ["read"],
      form_ids: [FORM_ID], // passes form_ids filter
    };

    await expect(
      checkFormPermissionLevel(ctx, FORM_ID, "VIEWER"),
    ).rejects.toThrow();
  });
});

describe("C-1: api_token cross-tenant access prevention in checkFormAccess", () => {
  it("returns false when user-scoped token has no DB access to form", async () => {
    const { db } = await import("@nexus-form/database");
    // form exists, owned by OWNER_ID; no formPermission for OTHER_USER_ID
    mockDbCall(db, [[{ id: FORM_ID, creatorId: OWNER_ID }], []]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
    };

    expect(await checkFormAccess(ctx, FORM_ID)).toBe(false);
  });

  it("returns true when user-scoped token user is the form creator", async () => {
    const { db } = await import("@nexus-form/database");
    mockDbCall(db, [[{ id: FORM_ID, creatorId: OTHER_USER_ID }]]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
    };

    expect(await checkFormAccess(ctx, FORM_ID)).toBe(true);
  });

  it("returns true when user-scoped token user has a formPermission entry", async () => {
    const { db } = await import("@nexus-form/database");
    mockDbCall(db, [
      [{ id: FORM_ID, creatorId: OWNER_ID }],
      [{ role: "VIEWER" }],
    ]);

    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
    };

    expect(await checkFormAccess(ctx, FORM_ID)).toBe(true);
  });

  it("returns false for anon token regardless of form_ids", async () => {
    const ctx: DualAuthContext = {
      user_id: "anon:tok-abc",
      auth_type: "api_token",
      token_id: "tok-abc",
      scopes: ["read"],
    };

    // No DB call expected — anon is rejected before DB lookup
    expect(await checkFormAccess(ctx, FORM_ID)).toBe(false);
  });

  it("returns false when form_ids excludes the form", async () => {
    const ctx: DualAuthContext = {
      user_id: OTHER_USER_ID,
      auth_type: "api_token",
      token_id: "tok-1",
      scopes: ["read"],
      form_ids: ["other-form"],
    };

    expect(await checkFormAccess(ctx, FORM_ID)).toBe(false);
  });
});
