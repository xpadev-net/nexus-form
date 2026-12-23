// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type UseFormContentAutosaveReturn,
  useFormContentAutosave,
} from "./use-form-content-autosave";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface PutInput {
  json: { plateContent: string; expectedVersion: number };
}

const { MockRpcError, server } = vi.hoisted(() => {
  class MockRpcError extends Error {
    constructor(readonly status: number) {
      super("rpc error");
    }
  }
  return {
    MockRpcError,
    server: {
      content: "[]",
      version: 1,
      puts: [] as PutInput["json"][],
      /** 次の保存の応答を保留する */
      hold: undefined as Promise<void> | undefined,
    },
  };
});

vi.mock("@/lib/api", () => ({
  baseUrl: "http://localhost:3001",
  client: {
    api: {
      forms: {
        ":id": {
          content: {
            $get: () => ({ method: "get" }),
            $put: (input: PutInput) => ({ method: "put", json: input.json }),
          },
        },
      },
    },
  },
  getShareTokenAuthorizationHeader: () => ({}),
  RpcError: MockRpcError,
  rpc: async (
    request: { method: "get" } | { method: "put"; json: PutInput["json"] },
  ) => {
    if (request.method === "get") {
      return {
        plateContent: server.content,
        plateContentVersion: server.version,
      };
    }
    server.puts.push(request.json);
    if (request.json.expectedVersion !== server.version) {
      throw new MockRpcError(409);
    }
    server.content = request.json.plateContent;
    server.version += 1;
    const plateContentVersion = server.version;
    const hold = server.hold;
    server.hold = undefined;
    await hold;
    return { plateContentVersion };
  },
}));

vi.mock("@/hooks/forms/use-editor-sse", () => ({ useEditorSSE: vi.fn() }));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const doc = (first: string, second: string) =>
  JSON.stringify(
    [
      ["a", first],
      ["b", second],
    ].map(([nodeId, text]) => ({ type: "p", nodeId, children: [{ text }] })),
  );

const initial = doc("one", "two");

let hook: UseFormContentAutosaveReturn;
let root: ReturnType<typeof createRoot>;

function Harness() {
  const [contentData] = useState({
    plateContent: initial,
    plateContentVersion: 1,
  });
  hook = useFormContentAutosave({
    contentData,
    contentRefetch: async () => undefined,
    formId: "form-1",
    getActiveTab: () => "editor",
  });
  return null;
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

/** 別の利用者が保存した状態にする */
const saveByOther = (content: string) => {
  server.content = content;
  server.version += 1;
};

describe("useFormContentAutosave merging", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(server, { content: initial, version: 1, puts: [] });
    root = createRoot(document.createElement("div"));
    act(() => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Harness />
        </QueryClientProvider>,
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("keeps both sides when the user types while a merge is saving", async () => {
    saveByOther(doc("one", "theirs"));
    let release = () => {};
    server.hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    act(() => hook.handleContentChange(doc("mine", "two")));
    await advance(2000);
    act(() => hook.handleContentChange(doc("mine, more", "two")));
    await act(async () => release());
    await advance(2000);

    expect(server.content).toBe(doc("mine, more", "theirs"));
  });

  it("keeps the chosen result when resolving a conflict conflicts again", async () => {
    saveByOther(doc("theirs", "two"));
    act(() => hook.handleContentChange(doc("mine", "two")));
    await advance(2000);
    expect(hook.conflictState).not.toBeNull();

    saveByOther(doc("theirs", "later"));
    await act(() => hook.resolveConflicts({ a: "local" }));
    await advance(2000);

    expect(server.content).toBe(doc("mine", "later"));
  });
});
