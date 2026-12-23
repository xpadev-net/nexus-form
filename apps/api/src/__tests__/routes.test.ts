import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Mock load-env to prevent dotenv side effects
vi.mock("../load-env", () => ({}));

const authMocks = vi.hoisted(() => ({
  createVerificationValue: vi.fn(async (data: unknown) => data),
  getSession: vi.fn(async () => null),
  handler: vi.fn(async (_request: Request) => new Response("ok")),
}));

// Mock @nexus-form/database to avoid real DB connections
vi.mock("@nexus-form/database", () => ({
  db: {
    query: {
      form: { findMany: vi.fn().mockResolvedValue([]) },
    },
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([]),
    insert: vi.fn().mockReturnThis(),
    values: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    delete: vi.fn().mockReturnThis(),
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
  formStructure: {},
  formSchedule: {
    id: "formSchedule.id",
    formId: "formSchedule.formId",
    processedAt: "formSchedule.processedAt",
    triggerAt: "formSchedule.triggerAt",
  },
  formShareLink: {},
  formIntegration: {},
  formResponse: {},
  fingerprintDetail: {},
  externalServiceValidationResult: {},
  formPermission: {},
  discordGuild: {},
  discordUser: {},
}));

// Mock better-auth to avoid initialization with real credentials
vi.mock("better-auth", () => ({
  betterAuth: () => ({
    handler: authMocks.handler,
    api: {
      getSession: authMocks.getSession,
    },
    $context: Promise.resolve({
      internalAdapter: {
        createVerificationValue: authMocks.createVerificationValue,
      },
    }),
  }),
}));

vi.mock("better-auth/adapters/drizzle", () => ({
  drizzleAdapter: vi.fn(),
}));

// Mock ioredis
vi.mock("ioredis", () => {
  const RedisMock = vi.fn().mockImplementation(() => ({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    del: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockRejectedValue(new Error("eval not configured")),
    disconnect: vi.fn(),
    quit: vi.fn(),
  }));
  return { default: RedisMock, Redis: RedisMock };
});

// Mock bullmq
vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(() => ({
    add: vi.fn(),
    close: vi.fn(),
  })),
  Worker: vi.fn().mockImplementation(() => ({
    close: vi.fn(),
  })),
}));

// Mock pino logger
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

// Mock drizzle-orm (eq, desc, and, count)
vi.mock("drizzle-orm", () => ({
  eq: vi.fn(),
  desc: vi.fn(),
  and: vi.fn(),
  count: vi.fn(),
  or: vi.fn(),
  sql: vi.fn(),
  isNull: vi.fn(),
  lte: vi.fn(),
}));

let app: Awaited<typeof import("../index")>["default"];

beforeAll(async () => {
  process.env.TRUSTED_PROXY_COUNT = "1";
  const mod = await import("../index");
  app = mod.default;
}, 120_000);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("API Route Integration Tests", () => {
  it("registers the response events stream before the response ID route", () => {
    const indexOfGet = (path: string) =>
      app.routes.findIndex((r) => r.method === "GET" && r.path === path);
    const events = indexOfGet("/api/forms/:id/responses/events");

    expect(events).toBeGreaterThanOrEqual(0);
    expect(events).toBeLessThan(
      indexOfGet("/api/forms/:id/responses/:responseId"),
    );
  });

  describe("GET /api/health", () => {
    it("should return 200 with status ok", async () => {
      const res = await app.request("/api/health");
      expect(res.status).toBe(200);

      const body = (await res.json()) as { status: string; timestamp: string };
      expect(body.status).toBe("ok");
      expect(body.timestamp).toBeDefined();
    });

    it("should include a valid ISO timestamp", async () => {
      const res = await app.request("/api/health");
      const body = (await res.json()) as { timestamp: string };
      const parsed = new Date(body.timestamp);
      expect(parsed.toISOString()).toBe(body.timestamp);
    });
  });

  describe("GET /api/csrf", () => {
    it("should return 200 with token information", async () => {
      const res = await app.request("/api/csrf");
      expect(res.status).toBe(200);

      const body = (await res.json()) as { token: string; note: string };
      expect(body.token).toBe("better-auth-managed");
      expect(body.note).toBeDefined();
    });

    it("rate limits CSRF token issuance by client IP", async () => {
      const { clearRateLimitStoreForTests } = await import("../lib/rate-limit");
      clearRateLimitStoreForTests();

      let res: Response | null = null;
      for (let i = 0; i < 61; i++) {
        res = await app.request("/api/csrf", {
          headers: { "x-forwarded-for": "203.0.113.72" },
        });
      }

      if (!res) throw new Error("Expected a response");
      expect(res.status).toBe(429);
      expect(res.headers.get("X-RateLimit-Limit")).toBe("60");
      await expect(res.json()).resolves.toMatchObject({
        error: { message: "Too many requests" },
      });
    });
  });

  describe("GET /api/auth-ext/me", () => {
    it("should return 401 when unauthenticated", async () => {
      const res = await app.request("/api/auth-ext/me");
      expect(res.status).toBe(401);

      const body = (await res.json()) as { error: string };
      expect(body.error).toBeDefined();
    });

    it("should allow null display names and serialize user dates", async () => {
      const { auth } = await import("../lib/auth");
      vi.mocked(auth.api.getSession).mockResolvedValueOnce({
        user: {
          id: "user-1",
          email: "user@example.com",
          name: null,
          role: "user",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-02T00:00:00.000Z"),
          emailVerified: true,
          image: null,
          isSuspended: false,
        },
        session: {
          id: "session-1",
          userId: "user-1",
          token: "session-token",
          expiresAt: new Date("2026-02-01T00:00:00.000Z"),
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-01-02T00:00:00.000Z"),
        },
      } as unknown as Awaited<ReturnType<typeof auth.api.getSession>>);

      const res = await app.request("/api/auth-ext/me");
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        user: { name: string | null; createdAt: string; updatedAt: string };
      };
      expect(body.user.name).toBeNull();
      expect(body.user.createdAt).toBe("2026-01-01T00:00:00.000Z");
      expect(body.user.updatedAt).toBe("2026-01-02T00:00:00.000Z");
    });
  });

  describe("POST /api/auth-ext/me", () => {
    it("should return 401 when unauthenticated", async () => {
      const res = await app.request("/api/auth-ext/me", {
        method: "POST",
      });
      // GET /me exists as a route; POST /me does not — either 401 or 404/405 is acceptable
      expect([401, 404, 405]).toContain(res.status);
    });
  });

  describe("POST /api/auth-ext/signin-with-invitation", () => {
    it("allows a valid invitation code under the rate limit", async () => {
      const originalCode = process.env.SIGNUP_INVITATION_CODE;
      process.env.SIGNUP_INVITATION_CODE = "valid-invitation-code";

      try {
        const res = await app.request("/api/auth-ext/signin-with-invitation", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://localhost:3000",
            "x-forwarded-for": "203.0.113.70",
          },
          body: JSON.stringify({ code: "valid-invitation-code" }),
        });

        expect(res.status).toBe(200);
        const setCookie = res.headers.get("set-cookie");
        expect(setCookie).toContain("invitation-token=");
        expect(setCookie).toContain("HttpOnly");
        expect(setCookie).toContain("SameSite=Lax");
        expect(setCookie).toContain("Max-Age=300");
        expect(setCookie).not.toContain("Secure");
        const token = setCookie?.match(/invitation-token=([a-f0-9]{64})/)?.[1];
        expect(token).toBeDefined();
        expect(authMocks.createVerificationValue).toHaveBeenCalledWith(
          expect.objectContaining({
            identifier: `signup-invitation:${token}`,
            value: "authorized",
            expiresAt: expect.any(Date),
          }),
        );
        await expect(res.json()).resolves.toMatchObject({
          ok: true,
          redirectUrl: "/api/auth/sign-in/social",
        });
      } finally {
        if (originalCode === undefined) {
          delete process.env.SIGNUP_INVITATION_CODE;
        } else {
          process.env.SIGNUP_INVITATION_CODE = originalCode;
        }
      }
    });

    it.each([
      {
        url: "https://localhost/api/auth-ext/signin-with-invitation",
        origin: "http://localhost:3000",
        nodeEnv: "test",
        ip: "203.0.113.75",
      },
      {
        url: "http://localhost/api/auth-ext/signin-with-invitation",
        origin: "http://localhost:3000",
        nodeEnv: "staging",
        ip: "203.0.113.76",
      },
      {
        url: "http://localhost/api/auth-ext/signin-with-invitation",
        origin: "https://app.example.com",
        nodeEnv: "development",
        ip: "203.0.113.77",
      },
    ])("sets a Secure invitation cookie outside local HTTP development ($url, $origin, $nodeEnv)", async ({
      url,
      origin,
      nodeEnv,
      ip,
    }) => {
      const originalCode = process.env.SIGNUP_INVITATION_CODE;
      const originalNodeEnv = process.env.NODE_ENV;
      process.env.SIGNUP_INVITATION_CODE = "valid-invitation-code";
      process.env.NODE_ENV = nodeEnv;

      try {
        const res = await app.request(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            "x-forwarded-for": ip,
          },
          body: JSON.stringify({ code: "valid-invitation-code" }),
        });

        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toContain("Secure");
      } finally {
        if (originalCode === undefined) {
          delete process.env.SIGNUP_INVITATION_CODE;
        } else {
          process.env.SIGNUP_INVITATION_CODE = originalCode;
        }
        if (originalNodeEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = originalNodeEnv;
        }
      }
    });

    it("fails closed when invitation authorization cannot be persisted", async () => {
      const originalCode = process.env.SIGNUP_INVITATION_CODE;
      process.env.SIGNUP_INVITATION_CODE = "valid-invitation-code";
      authMocks.createVerificationValue.mockRejectedValueOnce(
        new Error("database unavailable"),
      );

      try {
        const res = await app.request("/api/auth-ext/signin-with-invitation", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "203.0.113.73",
          },
          body: JSON.stringify({ code: "valid-invitation-code" }),
        });

        expect(res.status).toBe(500);
        expect(res.headers.get("set-cookie")).toBeNull();
      } finally {
        if (originalCode === undefined) {
          delete process.env.SIGNUP_INVITATION_CODE;
        } else {
          process.env.SIGNUP_INVITATION_CODE = originalCode;
        }
      }
    });

    it("rate limits invalid invitation code attempts by client IP", async () => {
      const originalCode = process.env.SIGNUP_INVITATION_CODE;
      process.env.SIGNUP_INVITATION_CODE = "valid-invitation-code";

      try {
        let res: Response | null = null;
        for (let i = 0; i < 11; i++) {
          res = await app.request("/api/auth-ext/signin-with-invitation", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-forwarded-for": "203.0.113.71",
            },
            body: JSON.stringify({ code: `wrong-${i}` }),
          });
        }

        if (!res) throw new Error("Expected a response");
        expect(res.status).toBe(429);
        await expect(res.json()).resolves.toMatchObject({
          error: { message: "Too many requests" },
        });
      } finally {
        if (originalCode === undefined) {
          delete process.env.SIGNUP_INVITATION_CODE;
        } else {
          process.env.SIGNUP_INVITATION_CODE = originalCode;
        }
      }
    });
  });

  describe("POST /api/auth/sign-in/social", () => {
    it("forwards direct social sign-in requests without an invitation", async () => {
      const res = await app.request("/api/auth/sign-in/social", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3000",
          "x-forwarded-for": "203.0.113.74",
        },
        body: JSON.stringify({
          provider: "discord",
          callbackURL: "http://localhost:3000/",
          requestSignUp: true,
        }),
      });

      expect(res.status).toBe(200);
      expect(authMocks.handler).toHaveBeenCalledTimes(1);
      const request = authMocks.handler.mock.calls[0]?.[0];
      if (!request) throw new Error("Expected Better Auth request");
      await expect(request.clone().json()).resolves.toEqual({
        provider: "discord",
        callbackURL: "http://localhost:3000/",
        requestSignUp: true,
      });
    });
  });

  describe("GET /api/forms", () => {
    it("should return 401 when unauthenticated", async () => {
      const res = await app.request("/api/forms");
      expect(res.status).toBe(401);

      const body = (await res.json()) as { error: string };
      expect(body.error).toBeDefined();
    });
  });

  describe("POST /api/forms", () => {
    it("should return 401 when unauthenticated", async () => {
      const res = await app.request("/api/forms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Test Form" }),
      });
      expect(res.status).toBe(401);
    });
  });

  describe("public form route ordering", () => {
    it("routes unauthenticated public form GET before authenticated forms middleware", async () => {
      const res = await app.request("/api/forms/public/public-form-id");

      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({
        error: "Form not found",
      });
    });

    it("routes unauthenticated public form submit before authenticated forms middleware", async () => {
      const res = await app.request("/api/forms/public/public-form-id/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);
    });

    it("routes unauthenticated shared link GET before authenticated forms middleware", async () => {
      const res = await app.request("/api/forms/shared/share-token");

      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({
        error: "Share link not found",
      });
    });

    it("rate limits public form GET by client IP", async () => {
      let res: Response | null = null;

      for (let i = 0; i < 61; i++) {
        res = await app.request("/api/forms/public/rate-limit-public-form", {
          headers: { "x-forwarded-for": "203.0.113.60" },
        });
      }

      if (!res) throw new Error("Expected a response");
      expect(res.status).toBe(429);
      await expect(res.json()).resolves.toMatchObject({
        error: { message: "Too many requests" },
      });
    });

    it("rate limits shared link GET by client IP", async () => {
      let res: Response | null = null;

      for (let i = 0; i < 61; i++) {
        res = await app.request("/api/forms/shared/rate-limit-share-token", {
          headers: { "x-forwarded-for": "203.0.113.61" },
        });
      }

      if (!res) throw new Error("Expected a response");
      expect(res.status).toBe(429);
      await expect(res.json()).resolves.toMatchObject({
        error: { message: "Too many requests" },
      });
    });
  });

  describe("GET /api/tokens", () => {
    it("should return 401 when unauthenticated", async () => {
      const res = await app.request("/api/tokens");
      expect(res.status).toBe(401);

      const body = (await res.json()) as {
        error: { message: string; code: string };
      };
      expect(body.error).toBeDefined();
    });
  });

  describe("POST /api/tokens", () => {
    it("should return 401 when unauthenticated", async () => {
      const res = await app.request("/api/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "test-token",
          scopes: ["read"],
        }),
      });
      expect(res.status).toBe(401);
    });
  });

  describe("Security headers", () => {
    it("should include X-Content-Type-Options header", async () => {
      const res = await app.request("/api/health");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    });

    it("should include X-Frame-Options header", async () => {
      const res = await app.request("/api/health");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
    });

    it("should include Referrer-Policy header", async () => {
      const res = await app.request("/api/health");
      expect(res.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
    });
  });

  describe("DELETE /api/forms/:id/blocks/sessions/:sessionId", () => {
    it("should return 404 because the route is not implemented", async () => {
      const res = await app.request(
        "/api/forms/form-1/blocks/sessions/session-1",
        { method: "DELETE" },
      );
      expect(res.status).toBe(404);
    });
  });

  describe("DELETE /api/forms/:id/blocks/sessions", () => {
    it("should return 404 because the route is not implemented", async () => {
      const res = await app.request("/api/forms/form-1/blocks/sessions", {
        method: "DELETE",
      });
      expect(res.status).toBe(404);
    });
  });

  describe("form management routes", () => {
    // ルーターを個別に mount するテストでは、ミドルウェアの path パターンが
    // どの経路にも一致しないミスを検出できない。組み立て済みアプリの全経路を対象にする。
    it("rejects every non-public form route without credentials", async () => {
      const { clearRateLimitStoreForTests } = await import("../lib/rate-limit");
      const isPublicRoute = (path: string) =>
        path.startsWith("/api/forms/public/") ||
        path === "/api/forms/invites/:token" ||
        path === "/api/forms/shared/:token";
      const routes = new Map(
        app.routes
          .filter(
            ({ method, path }) =>
              method !== "ALL" &&
              path.startsWith("/api/forms") &&
              !isPublicRoute(path),
          )
          .map(({ method, path }) => [`${method} ${path}`, { method, path }]),
      );
      expect(routes.size).toBeGreaterThan(50);

      const unguarded: string[] = [];
      for (const [name, { method, path }] of routes) {
        clearRateLimitStoreForTests();
        const res = await app.request(path.replace(/:[A-Za-z]+/g, "1"), {
          method,
          headers: { "Content-Type": "application/json" },
          ...(method === "GET" ? {} : { body: "{}" }),
        });
        if (res.status !== 401) unguarded.push(`${name} -> ${res.status}`);
      }

      expect(unguarded).toEqual([]);
    });
  });

  describe("Non-existent routes", () => {
    it("should return 404 for unknown paths", async () => {
      const res = await app.request("/api/non-existent-route");
      expect(res.status).toBe(404);
    });
  });
});
