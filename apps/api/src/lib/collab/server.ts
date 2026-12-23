import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Redis } from "@hocuspocus/extension-redis";
import { Hocuspocus } from "@hocuspocus/server";
import { type WebSocket, WebSocketServer } from "ws";
import { getRedisClient } from "../cache/redis-client";
import { logError } from "../logger";
import { resolveCollabAccess } from "./authorize";
import { registerCollabCloser } from "./connections";
import { syncCollabDocument } from "./persistence";

export const COLLAB_PATH = "/api/collab";

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

export interface UpgradableServer {
  on(
    event: "upgrade",
    listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
}

type RedisExtensionClient = NonNullable<
  ConstructorParameters<typeof Redis>[0]
>["redis"];

function toHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

export function startCollabServer(
  server: UpgradableServer,
  allowedOrigins: readonly string[],
) {
  const redis = getRedisClient();
  const hocuspocus = new Hocuspocus({
    name: `api-${randomUUID()}`,
    quiet: true,
    debounce: 2_000,
    maxDebounce: 10_000,
    // 複数インスタンス(ローリング更新中を含む)の間で更新を中継する
    extensions: redis
      ? // 拡張は別バージョンの ioredis の型を参照する。接続は複製して使われる。
        [new Redis({ redis: redis as unknown as RedisExtensionClient })]
      : [],
    async onAuthenticate({
      documentName,
      requestHeaders,
      token,
      connectionConfig,
    }) {
      const access = await resolveCollabAccess(
        documentName,
        requestHeaders,
        token,
      );
      if (access === "none") throw new Error("Forbidden");
      connectionConfig.readOnly = access === "view";
    },
    async onLoadDocument({ documentName, document }) {
      await syncCollabDocument(documentName, document, "load");
    },
    async onStoreDocument({ documentName, document }) {
      await syncCollabDocument(documentName, document, "store");
    },
  });
  registerCollabCloser((formId) => hocuspocus.closeConnections(formId));

  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
  });

  const accept = (socket: WebSocket, request: IncomingMessage) => {
    const connection = hocuspocus.handleConnection(
      socket,
      new Request(new URL(request.url ?? COLLAB_PATH, "http://localhost"), {
        headers: toHeaders(request),
      }),
    );
    socket.on("message", (data) => {
      const chunks = Array.isArray(data) ? Buffer.concat(data) : data;
      connection.handleMessage(new Uint8Array(chunks));
    });
    socket.on("close", (code, reason) => {
      connection.handleClose({ code, reason: reason.toString() });
    });
    socket.on("error", (error) => {
      logError("[collab] WebSocket error", "api", { error });
    });
  };

  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    // Cookie が自動送信されるため、許可したオリジン以外は接続させない
    const { origin } = request.headers;
    if (
      pathname !== COLLAB_PATH ||
      !origin ||
      !allowedOrigins.includes(origin)
    ) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => accept(ws, request));
  });

  return {
    /** 接続を閉じ、未保存の変更を書き出す */
    async destroy(): Promise<void> {
      registerCollabCloser(undefined);
      sockets.close();
      await hocuspocus.destroy();
    },
  };
}
