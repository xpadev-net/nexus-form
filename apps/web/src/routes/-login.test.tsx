// @vitest-environment jsdom

import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route as LoginRoute } from "./login";

const mocks = vi.hoisted(() => ({
  assign: vi.fn(),
}));

vi.mock("@/hooks/auth/use-auth", () => ({
  useAuth: () => ({
    session: { data: { session: { id: "session-1" } }, isPending: false },
  }),
}));

vi.mock("@/components/auth/signin-section", () => ({
  SignInSection: () => null,
}));

let root: Root | null = null;

async function openLogin(search: string) {
  const rootRoute = createRootRoute();
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      LoginRoute.update({
        id: "/login",
        path: "/login",
        getParentRoute: () => rootRoute,
      } as Parameters<typeof LoginRoute.update>[0]),
    ]),
    history: createMemoryHistory({ initialEntries: [`/login${search}`] }),
  });
  await router.load();

  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<RouterProvider router={router as never} />);
  });
  return router;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("scrollTo", vi.fn());
  // jsdom's location.assign is not configurable, so replace the global object
  // the component reads it from.
  vi.stubGlobal(
    "window",
    new Proxy(window, {
      get: (target, key) =>
        key === "location"
          ? { ...target.location, assign: mocks.assign }
          : Reflect.get(target, key, target),
    }),
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  mocks.assign.mockReset();
});

describe("/login redirect for a signed-in user", () => {
  it.each([
    "https://evil.com",
    "//evil.com",
    "/..//evil.com",
    "/\\evil.com",
  ])("ignores the unsafe target %s", async (target) => {
    const router = await openLogin(`?redirect=${encodeURIComponent(target)}`);

    expect(router.state.matches.at(-1)?.search).toEqual({
      redirect: undefined,
    });
    expect(mocks.assign.mock.calls).toEqual([["/"]]);
  });

  it("follows a same-origin target", async () => {
    await openLogin(`?redirect=${encodeURIComponent("/forms/f1/edit?tab=a")}`);

    expect(mocks.assign.mock.calls).toEqual([["/forms/f1/edit?tab=a"]]);
  });
});
