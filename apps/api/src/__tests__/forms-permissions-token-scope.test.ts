import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../load-env", () => ({}));

const mocks = vi.hoisted(() => ({
  validateApiTokenForForm: vi.fn(),
  getShareLinks: vi.fn(),
  getFormInvitations: vi.fn(),
  dbSelect: vi.fn(),
}));

vi.mock("@nexus-form/database", () => ({
  db: { select: mocks.dbSelect },
}));

vi.mock("@nexus-form/database/schema", () => ({
  apiToken: {},
  form: {},
  formInvitation: {},
  formPermission: {},
  formShareLink: {},
  user: {},
}));

vi.mock("drizzle-orm", () => ({ and: vi.fn(), eq: vi.fn() }));

vi.mock("../lib/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));

// 本物の dual-auth を通して、ルートが要求するスコープを検証する
vi.mock("../lib/tokens", () => ({
  NonAdminTokenOwnerError: class extends Error {},
  SuspendedTokenOwnerError: class extends Error {},
  validateApiToken: vi.fn(),
  validateApiTokenForForm: mocks.validateApiTokenForForm,
  validateApiTokenWithScopes: vi.fn(),
}));

vi.mock("../lib/forms/permission-service", () => ({
  getShareLinks: mocks.getShareLinks,
  getFormInvitations: mocks.getFormInvitations,
}));

import { formsPermissionsRouter } from "../routes/forms-permissions";

function requestWithToken(path: string, scopes: string[]) {
  mocks.validateApiTokenForForm.mockResolvedValue({
    user_id: "owner-1",
    token_id: "token-1",
    scopes,
    form_ids: ["form-1"],
  });
  return formsPermissionsRouter.request(path, {
    headers: { authorization: "Bearer test-token" },
  });
}

describe("join token reads require the write scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dbSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: () =>
            Promise.resolve([{ id: "form-1", creatorId: "owner-1" }]),
        }),
      }),
    });
    mocks.getShareLinks.mockResolvedValue({
      share_links: [],
      total: 0,
      page: 1,
      limit: 20,
    });
  });

  it.each([
    "/form-1/invitations",
    "/form-1/invitations/invitation-1",
    "/form-1/share-links",
    "/form-1/share-links/link-1",
  ])("rejects a read-only token for GET %s", async (path) => {
    const response = await requestWithToken(path, ["read"]);

    expect(response.status).toBe(403);
    expect(mocks.getShareLinks).not.toHaveBeenCalled();
    expect(mocks.getFormInvitations).not.toHaveBeenCalled();
  });

  it("allows a token with the write scope", async () => {
    const response = await requestWithToken("/form-1/share-links", [
      "read",
      "write",
    ]);

    expect(response.status).toBe(200);
    expect(mocks.getShareLinks).toHaveBeenCalled();
  });
});
