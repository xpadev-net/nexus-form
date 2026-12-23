/**
 * API 用 Redis Pub/Sub パブリッシャー
 *
 * フォームへのアクセス権の剥奪を、接続中のクライアントを持つインスタンスに通知する
 */

import type { RedisPublisherClient } from "@nexus-form/integrations";
import type {
  SseAccessRevokedEvent,
  SseAccessRevokeTarget,
} from "@nexus-form/shared";
import { getValidationChannel } from "@nexus-form/shared";
import Redis from "ioredis";
import { closeLocalSseConnectionsForAccessRevoked } from "../routes/forms-sse";
import {
  COLLAB_REVOKED_CHANNEL,
  closeCollabConnections,
} from "./collab/connections";
import { logError } from "./logger";
import { getRedisConnection } from "./redis";

function createPublisherClient(): RedisPublisherClient | null {
  // Redis 環境変数が設定されていない場合は null を返す
  if (
    !process.env.REDIS_URL &&
    !process.env.REDIS_HOST &&
    !process.env.REDIS_SENTINELS
  ) {
    return null;
  }

  const { connection } = getRedisConnection();

  // BullMQ 向けの設定を publisher 向けに上書き
  const {
    maxRetriesPerRequest: _,
    enableOfflineQueue: __,
    ...rest
  } = connection;

  return new Redis({
    ...rest,
    maxRetriesPerRequest: 3,
  });
}

function describeAccessRevokeTarget(
  target: SseAccessRevokeTarget,
): Record<string, string> {
  if (target.targetType === "user") {
    return { targetType: target.targetType, userId: target.userId };
  }
  if (target.targetType === "share_link") {
    return {
      targetType: target.targetType,
      shareLinkId: target.shareLinkId,
    };
  }
  return { targetType: target.targetType };
}

function serializeAccessRevokedEvent(event: SseAccessRevokedEvent): string {
  const wireEvent =
    event.targetType === "share_link"
      ? { ...event, userId: `share-link:${event.shareLinkId}` }
      : event;
  return JSON.stringify(wireEvent);
}

/**
 * Notifies active SSE subscribers that a user's form access was revoked.
 *
 * Publishes to the validation and collaboration channels so open connections close.
 */
export async function publishSseAccessRevoked(
  formId: string,
  target: SseAccessRevokeTarget,
): Promise<void> {
  const event: SseAccessRevokedEvent = {
    type: "sse_access_revoked",
    formId,
    ...target,
    timestamp: new Date().toISOString(),
  };
  const targetLogFields = describeAccessRevokeTarget(target);
  closeCollabConnections(formId);
  let closedLocalConnections = 0;

  try {
    closedLocalConnections =
      await closeLocalSseConnectionsForAccessRevoked(event);
  } catch (error) {
    logError("Failed to close local SSE access revoke clients", "service", {
      error: error instanceof Error ? error.message : String(error),
      formId,
      ...targetLogFields,
    });
  }

  const payload = serializeAccessRevokedEvent(event);
  let client: RedisPublisherClient | null = null;
  try {
    client = createPublisherClient();
  } catch (error) {
    logError("Failed to initialize SSE access revoke publisher", "service", {
      error: error instanceof Error ? error.message : String(error),
      formId,
      closedLocalConnections,
      ...targetLogFields,
    });
    return;
  }

  if (!client) return;

  try {
    await Promise.all([
      client.publish(getValidationChannel(formId), payload),
      client.publish(COLLAB_REVOKED_CHANNEL, formId),
    ]);
  } catch (error) {
    logError("Failed to publish SSE access revoke event", "service", {
      error: error instanceof Error ? error.message : String(error),
      formId,
      closedLocalConnections,
      ...targetLogFields,
    });
  } finally {
    await client.quit().catch(() => undefined);
  }
}
