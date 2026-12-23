import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Redis } from "@hocuspocus/extension-redis";
import { Hocuspocus } from "@hocuspocus/server";
import { type WebSocket, WebSocketServer } from "ws";
import type * as Y from "yjs";
import { getRedisClient } from "../cache/redis-client";
import { logError } from "../logger";
import { publishEditorEvent } from "../redis-publisher";
import { resolveCollabAccess } from "./authorize";
import {
  COLLAB_REVOKED_CHANNEL,
  CollabRejectedError,
  registerCollabHandlers,
} from "./connections";
import { findOutdatedDocuments, syncCollabDocument } from "./persistence";
import { revalidateConnections } from "./revalidate";

export const COLLAB_PATH = "/api/collab";

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const OUTDATED_CHECK_INTERVAL_MS = 2_000;
const REVALIDATE_INTERVAL_MS = 30_000;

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

  /** 保存を拒否した場合は false を返す */
  const store = async (formId: string, document: Y.Doc): Promise<boolean> => {
    const { version, rejected } = await syncCollabDocument(
      formId,
      document,
      "store",
    );
    if (rejected) {
      logError("[collab] Document exceeds the size limit", "api", { formId });
      hocuspocus.closeConnections(formId);
      return false;
    }
    if (version === undefined) return true;
    void publishEditorEvent({
      type: "document_changed",
      formId,
      updatedBy: "collab",
      version,
      timestamp: new Date().toISOString(),
    });
    return true;
  };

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
      return { headers: requestHeaders, token, access };
    },
    async onLoadDocument({ documentName, document }) {
      await syncCollabDocument(documentName, document, "load");
    },
    async onStoreDocument({ documentName, document }) {
      await store(documentName, document);
    },
  });
  registerCollabHandlers({
    close: (formId) => hocuspocus.closeConnections(formId),
    async flush(formId) {
      // Redis がなければ、このプロセスで開いていないドキュメントに変更はない
      if (!redis && !hocuspocus.documents.has(formId)) return;
      const direct = await hocuspocus.openDirectConnection(formId);
      try {
        if (direct.document && !(await store(formId, direct.document))) {
          throw new CollabRejectedError();
        }
      } finally {
        await direct.disconnect();
      }
    },
  });

  // 別のインスタンスで行われた権限の剥奪を受け取る
  const subscriber = redis?.duplicate();
  subscriber?.on("error", (error) => {
    logError("[collab] Redis subscriber error", "api", { error });
  });
  subscriber?.on("message", (_channel, formId) => {
    hocuspocus.closeConnections(formId);
  });
  subscriber?.subscribe(COLLAB_REVOKED_CHANNEL).catch((error: unknown) => {
    logError("[collab] Failed to subscribe to revocations", "api", { error });
  });

  let checking = false;
  const reloadOutdated = async () => {
    if (checking) return;
    checking = true;
    try {
      const open = [...hocuspocus.documents.keys()];
      for (const formId of await findOutdatedDocuments(open)) {
        const document = hocuspocus.documents.get(formId);
        if (document) await store(formId, document);
      }
    } catch (error) {
      logError("[collab] Failed to reload documents", "api", { error });
    } finally {
      checking = false;
    }
  };
  const outdatedCheck = setInterval(
    () => void reloadOutdated(),
    OUTDATED_CHECK_INTERVAL_MS,
  );
  outdatedCheck.unref();

  const revalidation = setInterval(() => {
    revalidateConnections(
      hocuspocus.documents.values(),
      resolveCollabAccess,
    ).catch((error: unknown) => {
      logError("[collab] Failed to revalidate connections", "api", { error });
    });
  }, REVALIDATE_INTERVAL_MS);
  revalidation.unref();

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
      registerCollabHandlers(undefined);
      clearInterval(outdatedCheck);
      clearInterval(revalidation);
      await subscriber?.quit().catch(() => undefined);
      sockets.close();
      await hocuspocus.destroy();
    },
  };
}
