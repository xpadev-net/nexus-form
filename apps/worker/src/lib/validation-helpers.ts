/**
 * バリデーションハンドラ共通ユーティリティ
 */

import {
  db,
  externalServiceValidationResult,
  formIntegration,
  formResponse,
  formSnapshot,
} from "@nexus-form/database";
import type { ValidationSSEEvent } from "@nexus-form/shared";
import {
  buildValidationOutboxJobId,
  extractQuestionsFromPlateContent,
  getValidationResultId,
  VALIDATION_RETRY_JOB_PREFIX,
  VALIDATION_REVALIDATION_JOB_PREFIX,
} from "@nexus-form/shared";
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { publishValidationEvent } from "./redis-publisher";
import {
  extractReferencedValueFromJson,
  ReferencedValueError,
  type ReferencedValueErrorCode,
} from "./response-data-extractor";
import { enqueueValidationRefreshSheetsSyncJob } from "./sheets-sync-queue";

export class ConcurrentDeleteError extends Error {
  constructor(
    public readonly responseId: string,
    public readonly ruleId: string,
    public readonly referencedBlockId: string,
  ) {
    super(
      `markValidationProcessing: row deleted concurrently for responseId=${responseId} ruleId=${ruleId} referencedBlockId=${referencedBlockId}`,
    );
    this.name = "ConcurrentDeleteError";
  }
}

export class ValidationCancelledError extends Error {
  constructor(
    public readonly responseId: string,
    public readonly ruleId: string,
    public readonly referencedBlockId: string,
  ) {
    super(
      `Validation cancelled concurrently for responseId=${responseId} ruleId=${ruleId} referencedBlockId=${referencedBlockId}`,
    );
    this.name = "ValidationCancelledError";
  }
}

export class StaleValidationJobError extends Error {
  constructor(
    public readonly responseId: string,
    public readonly ruleId: string,
    public readonly referencedBlockId: string,
    public readonly expectedJobId: string | null,
    public readonly actualJobId: string | null,
  ) {
    super(
      `Stale validation job ignored for responseId=${responseId} ruleId=${ruleId} referencedBlockId=${referencedBlockId} expectedJobId=${expectedJobId} actualJobId=${actualJobId ?? "null"}`,
    );
    this.name = "StaleValidationJobError";
  }
}

export class ReferencedBlockMissingError extends Error {
  constructor(
    public readonly formId: string,
    public readonly responseId: string,
    public readonly ruleId: string,
    public readonly referencedBlockId: string,
  ) {
    super(
      `Referenced block missing: rule=${ruleId} referencedBlockId=${referencedBlockId}`,
    );
    this.name = "ReferencedBlockMissingError";
  }
}

export class ReferencedValueUnavailableError extends Error {
  constructor(
    public readonly formId: string,
    public readonly code: ReferencedValueErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ReferencedValueUnavailableError";
  }
}

export class FormResponseNotFoundError extends Error {
  constructor(public readonly responseId: string) {
    super(`Form response not found: ${responseId}`);
    this.name = "FormResponseNotFoundError";
  }
}

/**
 * バリデーションルールとレスポンスデータを取得する。
 * ブロック存在確認は公開済みスナップショットの plateContent を基準とする。
 * ドラフトでブロックが削除されていても、スナップショット上に存在すれば MISSING にしない。
 * フォームが非公開 (isActive なし) の場合はバージョン降順で最新スナップショットにフォールバックする。
 */
export async function getValidationContext(
  responseId: string,
  ruleId: string,
  referencedBlockId: string,
  snapshotVersion?: number,
) {
  // responseId は一意なので、FormResponse と対象フォームの最新 snapshot を
  // 1 往復で取得する。snapshot が無い場合でも response の存在判定は維持する。
  const [contextRow] = await db
    .select({
      id: formResponse.id,
      formId: formResponse.formId,
      responseDataJson: formResponse.responseDataJson,
      submittedAt: formResponse.submittedAt,
      updatedAt: formResponse.updatedAt,
      respondentUuid: formResponse.respondentUuid,
      userAgent: formResponse.userAgent,
      sessionId: formResponse.sessionId,
      countryCode: formResponse.countryCode,
      snapshotPlateContent: formSnapshot.plateContent,
    })
    .from(formResponse)
    .leftJoin(
      formSnapshot,
      snapshotVersion === undefined
        ? eq(formSnapshot.formId, formResponse.formId)
        : and(
            eq(formSnapshot.formId, formResponse.formId),
            eq(formSnapshot.version, snapshotVersion),
          ),
    )
    .where(eq(formResponse.id, responseId))
    .orderBy(sql`${formSnapshot.isActive} = 1 DESC`, desc(formSnapshot.version))
    .limit(1);
  const response = contextRow
    ? {
        id: contextRow.id,
        formId: contextRow.formId,
        responseDataJson: contextRow.responseDataJson,
        submittedAt: contextRow.submittedAt,
        updatedAt: contextRow.updatedAt,
        respondentUuid: contextRow.respondentUuid,
        userAgent: contextRow.userAgent,
        sessionId: contextRow.sessionId,
        countryCode: contextRow.countryCode,
      }
    : null;
  if (!response) {
    throw new FormResponseNotFoundError(responseId);
  }

  let snapshotPlateContent = contextRow?.snapshotPlateContent ?? null;
  if (!snapshotPlateContent && snapshotVersion !== undefined) {
    const [fallbackSnapshot] = await db
      .select({ plateContent: formSnapshot.plateContent })
      .from(formSnapshot)
      .where(eq(formSnapshot.formId, response.formId))
      .orderBy(
        sql`${formSnapshot.isActive} = 1 DESC`,
        desc(formSnapshot.version),
      )
      .limit(1);
    snapshotPlateContent = fallbackSnapshot?.plateContent ?? null;
  }

  let blockIds: Set<string>;
  try {
    const raw = snapshotPlateContent;
    const parsed = raw ? JSON.parse(raw) : [];
    const questions = Array.isArray(parsed)
      ? extractQuestionsFromPlateContent(parsed)
      : [];
    blockIds = new Set(questions.map((q) => q.blockId));
  } catch {
    blockIds = new Set();
  }

  if (!blockIds.has(referencedBlockId)) {
    throw new ReferencedBlockMissingError(
      response.formId,
      responseId,
      ruleId,
      referencedBlockId,
    );
  }

  try {
    const referencedValue = extractReferencedValueFromJson(
      response.responseDataJson,
      referencedBlockId,
      response.id,
    );
    return { response, referencedValue };
  } catch (error) {
    if (error instanceof ReferencedValueError) {
      throw new ReferencedValueUnavailableError(
        response.formId,
        error.code,
        error.message,
      );
    }
    throw error;
  }
}

/**
 * Writes one validation result row, preserves the originating snapshotVersion when present,
 * publishes the validation SSE event, and enqueues a Sheets refresh once the response no
 * longer has unfinished validation work.
 *
 * INSERT ... ON DUPLICATE KEY UPDATE で競合状態を回避する。
 */
export async function writeValidationResult(params: {
  responseId: string;
  formId: string;
  ruleId: string;
  referencedBlockId: string;
  service: string;
  status?: "COMPLETED" | "FAILED" | "MISSING";
  success: boolean | null;
  metadata?: unknown;
  errorCode?: string;
  errorMessage?: string;
  jobId?: string;
  snapshotVersion?: number;
  /** Leave the row alone unless this job still owns it and it is unfinished. */
  onlyIfUnfinished?: boolean;
}): Promise<string> {
  const now = new Date();
  const status: "COMPLETED" | "FAILED" | "MISSING" =
    params.status ?? (params.success ? "COMPLETED" : "FAILED");
  const resultId = getValidationResultId(params);

  const validationWriteOutcome = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        status: externalServiceValidationResult.status,
        errorCode: externalServiceValidationResult.errorCode,
        jobId: externalServiceValidationResult.jobId,
        enqueueMode: externalServiceValidationResult.enqueueMode,
      })
      .from(externalServiceValidationResult)
      .where(eq(externalServiceValidationResult.id, resultId))
      .for("update");

    if (
      existing?.status === "FAILED" &&
      existing.errorCode === "CANCELLED_BY_USER"
    ) {
      return { skipped: true };
    }
    if (
      existing?.jobId !== null &&
      existing?.jobId !== undefined &&
      existing.jobId !== params.jobId
    ) {
      return { skipped: true };
    }
    if (params.onlyIfUnfinished) {
      const isUnfinished =
        existing?.status === "PENDING" || existing?.status === "PROCESSING";
      // The outbox job may run before the API has recorded its id on the row.
      const isOwned =
        existing?.jobId === params.jobId ||
        existing?.enqueueMode === "LEGACY" ||
        params.jobId === buildValidationOutboxJobId(resultId);
      if (!isUnfinished || !isOwned) return { skipped: true };
    }

    await tx
      .select({ id: formResponse.id })
      .from(formResponse)
      .where(eq(formResponse.id, params.responseId))
      .for("update");

    await tx
      .insert(externalServiceValidationResult)
      .values({
        id: resultId,
        responseId: params.responseId,
        ruleId: params.ruleId,
        referencedBlockId: params.referencedBlockId,
        snapshotVersion: params.snapshotVersion ?? null,
        service: params.service,
        status,
        success: params.success,
        attemptCount: 1,
        lastAttemptAt: now,
        metadata: params.metadata ?? null,
        errorCode: params.errorCode ?? null,
        errorMessage: params.errorMessage ?? null,
        jobId: params.jobId ?? null,
      })
      .onDuplicateKeyUpdate({
        set: {
          id: resultId,
          status,
          success: params.success,
          attemptCount: sql`${externalServiceValidationResult.attemptCount} + 1`,
          lastAttemptAt: now,
          metadata: params.metadata ?? null,
          errorCode: params.errorCode ?? null,
          errorMessage: params.errorMessage ?? null,
          jobId: params.jobId ?? null,
          ...(params.snapshotVersion === undefined
            ? {}
            : { snapshotVersion: params.snapshotVersion }),
        },
      });

    const incompleteValidationResultWhere = and(
      eq(externalServiceValidationResult.responseId, params.responseId),
      params.snapshotVersion === undefined
        ? isNull(externalServiceValidationResult.snapshotVersion)
        : eq(
            externalServiceValidationResult.snapshotVersion,
            params.snapshotVersion,
          ),
      or(
        eq(externalServiceValidationResult.status, "PENDING"),
        eq(externalServiceValidationResult.status, "PROCESSING"),
      ),
    );
    const incompleteValidationResults = await tx
      .select({ id: externalServiceValidationResult.id })
      .from(externalServiceValidationResult)
      .where(incompleteValidationResultWhere)
      .for("update");

    return {
      skipped: false,
      shouldRefreshSheets: incompleteValidationResults.length === 0,
    };
  });

  if (validationWriteOutcome.skipped) {
    return resultId;
  }
  const shouldRefreshSheets =
    validationWriteOutcome.shouldRefreshSheets ?? false;

  const event: ValidationSSEEvent = {
    type: "validation_status_changed",
    formId: params.formId,
    responseId: params.responseId,
    validationResultId: resultId,
    ruleId: params.ruleId,
    referencedBlockId: params.referencedBlockId,
    service: params.service,
    status,
    success: params.success,
    timestamp: now.toISOString(),
  };
  await publishValidationEvent(event);

  if (shouldRefreshSheets) {
    try {
      const [sheetsIntegration] = await db
        .select({ id: formIntegration.id })
        .from(formIntegration)
        .where(eq(formIntegration.formId, params.formId))
        .limit(1);
      if (sheetsIntegration) {
        await enqueueValidationRefreshSheetsSyncJob({
          formId: params.formId,
          integrationId: sheetsIntegration.id,
          responseId: params.responseId,
          snapshotVersion: params.snapshotVersion,
        });
      }
    } catch (error) {
      console.warn(
        "[validation-helpers] Failed to enqueue Sheets validation refresh:",
        error,
      );
    }
  }

  return resultId;
}

/**
 * 再試行を使い切ったジョブの結果行が PENDING / PROCESSING のまま残らないよう FAILED にする。
 * 他のジョブが所有する行・終端済みの行・削除済みの行は変更しない。
 */
export async function failUnfinishedValidation(params: {
  responseId: string;
  ruleId: string;
  referencedBlockId: string;
  service: string;
  jobId?: string;
  snapshotVersion?: number;
}): Promise<void> {
  const [response] = await db
    .select({ formId: formResponse.formId })
    .from(formResponse)
    .where(eq(formResponse.id, params.responseId))
    .limit(1);
  if (!response) return;

  await writeValidationResult({
    ...params,
    formId: response.formId,
    success: false,
    errorCode: "VALIDATION_JOB_FAILED",
    errorMessage: "Validation job failed before producing a result",
    onlyIfUnfinished: true,
  });
}

/**
 * バリデーション結果のステータスを PROCESSING に更新し、SSEイベントを publish する。
 */
export async function markValidationProcessing(params: {
  responseId: string;
  ruleId: string;
  referencedBlockId: string;
  formId: string;
  service: string;
  jobId?: string;
}) {
  const resultId = getValidationResultId(params);

  const processingUpdate: {
    id: string;
    status: "PROCESSING";
    jobId?: string;
  } = { id: resultId, status: "PROCESSING" };
  if (params.jobId !== undefined) {
    processingUpdate.jobId = params.jobId;
  }

  const expectedStableOutboxJobId = buildValidationOutboxJobId(resultId);
  const isExpectedStableOutboxJob = params.jobId === expectedStableOutboxJobId;
  const usesStrictJobOwnership =
    params.jobId?.startsWith(VALIDATION_RETRY_JOB_PREFIX) === true ||
    params.jobId?.startsWith(VALIDATION_REVALIDATION_JOB_PREFIX) === true;
  const ownershipCondition =
    params.jobId === undefined
      ? isNull(externalServiceValidationResult.jobId)
      : usesStrictJobOwnership
        ? eq(externalServiceValidationResult.jobId, params.jobId)
        : or(
            isNull(externalServiceValidationResult.jobId),
            eq(externalServiceValidationResult.jobId, params.jobId),
          );
  const notCancelledCondition = or(
    ne(externalServiceValidationResult.status, "FAILED"),
    isNull(externalServiceValidationResult.errorCode),
    ne(externalServiceValidationResult.errorCode, "CANCELLED_BY_USER"),
  );
  const admissionCondition = isExpectedStableOutboxJob
    ? and(
        eq(externalServiceValidationResult.enqueueMode, "STABLE"),
        or(
          and(
            eq(externalServiceValidationResult.status, "PENDING"),
            or(
              isNull(externalServiceValidationResult.jobId),
              eq(
                externalServiceValidationResult.jobId,
                expectedStableOutboxJobId,
              ),
            ),
          ),
          and(
            eq(externalServiceValidationResult.status, "PROCESSING"),
            eq(
              externalServiceValidationResult.jobId,
              expectedStableOutboxJobId,
            ),
          ),
        ),
      )
    : usesStrictJobOwnership
      ? and(ownershipCondition, notCancelledCondition)
      : and(
          eq(externalServiceValidationResult.enqueueMode, "LEGACY"),
          ownershipCondition,
          notCancelledCondition,
        );

  const processingResult = await db.transaction(async (tx) => {
    const updateResult = await tx
      .update(externalServiceValidationResult)
      .set(processingUpdate)
      .where(
        and(
          eq(externalServiceValidationResult.responseId, params.responseId),
          eq(externalServiceValidationResult.ruleId, params.ruleId),
          eq(
            externalServiceValidationResult.referencedBlockId,
            params.referencedBlockId,
          ),
          admissionCondition,
        ),
      );

    if ((updateResult[0]?.affectedRows ?? 0) > 0) {
      return { type: "updated" as const };
    }

    const [existing] = await tx
      .select({
        status: externalServiceValidationResult.status,
        errorCode: externalServiceValidationResult.errorCode,
        enqueueMode: externalServiceValidationResult.enqueueMode,
        jobId: externalServiceValidationResult.jobId,
      })
      .from(externalServiceValidationResult)
      .where(
        and(
          eq(externalServiceValidationResult.responseId, params.responseId),
          eq(externalServiceValidationResult.ruleId, params.ruleId),
          eq(
            externalServiceValidationResult.referencedBlockId,
            params.referencedBlockId,
          ),
        ),
      )
      .for("update");

    if (isExpectedStableOutboxJob) {
      return { actualJobId: existing?.jobId ?? null, type: "stale" as const };
    }
    if (usesStrictJobOwnership) {
      if (
        existing?.status === "FAILED" &&
        existing.errorCode === "CANCELLED_BY_USER"
      ) {
        return { type: "cancelled" as const };
      }
      if (existing?.jobId !== params.jobId) {
        return {
          actualJobId: existing?.jobId ?? null,
          type: "stale" as const,
        };
      }
    } else if (existing?.enqueueMode === "STABLE") {
      return { actualJobId: existing.jobId ?? null, type: "stale" as const };
    }
    if (
      existing?.status === "FAILED" &&
      existing.errorCode === "CANCELLED_BY_USER"
    ) {
      return { type: "cancelled" as const };
    }
    if (
      existing?.jobId !== null &&
      existing?.jobId !== undefined &&
      existing.jobId !== params.jobId
    ) {
      return { actualJobId: existing.jobId, type: "stale" as const };
    }

    return { type: "deleted" as const };
  });

  // mysql2 includes CLIENT_FOUND_ROWS by default, so affectedRows counts matched
  // rows (not changed rows). affectedRows === 0 is diagnosed under the same
  // transaction so stale ownership, cancellation, and deletion stay distinct.
  if (processingResult.type === "cancelled") {
    throw new ValidationCancelledError(
      params.responseId,
      params.ruleId,
      params.referencedBlockId,
    );
  }
  if (processingResult.type === "stale") {
    throw new StaleValidationJobError(
      params.responseId,
      params.ruleId,
      params.referencedBlockId,
      params.jobId ?? null,
      processingResult.actualJobId,
    );
  }
  if (processingResult.type === "deleted") {
    throw new ConcurrentDeleteError(
      params.responseId,
      params.ruleId,
      params.referencedBlockId,
    );
  }

  const event: ValidationSSEEvent = {
    type: "validation_status_changed",
    formId: params.formId,
    responseId: params.responseId,
    validationResultId: resultId,
    ruleId: params.ruleId,
    referencedBlockId: params.referencedBlockId,
    service: params.service,
    status: "PROCESSING",
    success: null,
    timestamp: new Date().toISOString(),
  };
  await publishValidationEvent(event);
}
