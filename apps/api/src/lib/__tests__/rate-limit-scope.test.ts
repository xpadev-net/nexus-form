import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../cache/redis-client", () => ({ getRedisClient: () => null }));

import { clearRateLimitStoreForTests, createRateLimit } from "../rate-limit";

const limit = (maxRequests: number) =>
  createRateLimit({ windowMs: 60_000, maxRequests });

const app = new Hono()
  .get("/forms/:id", limit(5), (c) => c.text("ok"))
  .post("/forms/:id/verify-password", limit(1), (c) => c.text("ok"))
  .post("/forms/:id/submit", limit(1), (c) => c.text("ok"));

const status = async (method: string, path: string) =>
  (await app.request(path, { method })).status;

describe("default rate limit key", () => {
  beforeEach(() => clearRateLimitStoreForTests());

  it("counts each route separately", async () => {
    for (let i = 0; i < 3; i++) {
      expect(await status("GET", "/forms/a")).toBe(200);
    }
    expect(await status("POST", "/forms/a/verify-password")).toBe(200);
    expect(await status("POST", "/forms/a/submit")).toBe(200);
  });

  it("does not grant a new budget for another ID", async () => {
    expect(await status("POST", "/forms/a/submit")).toBe(200);
    expect(await status("POST", "/forms/b/submit")).toBe(429);
  });
});
