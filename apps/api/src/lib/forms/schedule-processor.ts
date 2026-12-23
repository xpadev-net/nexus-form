import { db } from "@nexus-form/database";
import { form, formSchedule } from "@nexus-form/database/schema";
import type { FormStatusValue } from "@nexus-form/shared";
import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import {
  InvalidSnapshotStructureError,
  SnapshotNotFoundError,
} from "../errors/form-errors";
import { logError } from "../logger";
import {
  activateSnapshotInTransaction,
  transitionPublicationStatusInTransaction,
} from "./snapshot-repository";
import type { TransactionClient } from "./types";

const NO_SCHEDULE_CHANGES_MESSAGE = "No schedule changes needed";
const ALREADY_PROCESSED_MESSAGE =
  "Schedule was already processed by another worker; skipped";

/**
 * スケジュール処理結果の型定義
 */
export interface ScheduleProcessResult {
  processed: boolean;
  statusChanged: boolean;
  newStatus: FormStatusValue;
  message: string;
}

function getAffectedRows(updateResult: unknown): number {
  if (!Array.isArray(updateResult)) return 0;
  const [header] = updateResult;
  if (typeof header !== "object" || header === null) return 0;
  if (!("affectedRows" in header)) return 0;
  return typeof header.affectedRows === "number" ? header.affectedRows : 0;
}

/**
 * Marks a schedule CANCELLED: processedAt earlier than triggerAt is how the
 * schedule API tells cancelled schedules from executed ones.
 */
function cancelledScheduleValues() {
  return {
    processedAt: sql`${formSchedule.triggerAt} - INTERVAL 1 SECOND`,
  };
}

/**
 * Cancels every due, unprocessed schedule of a form without applying it.
 * The caller must already hold the form row lock (lock order: Form ->
 * FormSchedule).
 */
export async function cancelDueSchedulesInTransaction(
  tx: TransactionClient,
  formId: string,
  currentTime: Date,
): Promise<number> {
  const result = await tx
    .update(formSchedule)
    .set(cancelledScheduleValues())
    .where(
      and(
        eq(formSchedule.formId, formId),
        isNull(formSchedule.processedAt),
        lte(formSchedule.triggerAt, currentTime),
      ),
    );
  return getAffectedRows(result);
}

/**
 * フォームのスケジュール処理を実行
 *
 * ## タイムゾーン処理について
 * - すべての日時はUTC形式でデータベースに保存されます
 * - `triggerAt`と`currentTime`の比較はUTC時刻として行われます
 */
export async function processFormSchedule(
  formId: string,
  currentTime: Date = new Date(),
): Promise<ScheduleProcessResult> {
  try {
    const result = await db.transaction(async (tx) => {
      const snapshotSchedules: Array<{
        id: string;
        snapshotVersion: number;
      }> = [];

      // フォームと due schedule を同一 TX でロックして stale read を避ける。
      const [foundForm] = await tx
        .select({
          id: form.id,
          status: form.status,
          publishedAt: form.publishedAt,
          unpublishedAt: form.unpublishedAt,
          creatorId: form.creatorId,
        })
        .from(form)
        .where(eq(form.id, formId))
        .for("update", { skipLocked: true })
        .limit(1);

      if (!foundForm) {
        const [existing] = await tx
          .select({ status: form.status })
          .from(form)
          .where(eq(form.id, formId))
          .limit(1);

        if (!existing) {
          throw new Error("Form not found");
        }

        return {
          snapshotSchedules,
          processed: false,
          statusChanged: false,
          newStatus: existing.status,
          message:
            "Form is locked by another transaction; skipped schedule processing",
        };
      }

      // アーカイブ済みフォームの状態や公開版はスケジュールで変更しない。
      if (foundForm.status === "ARCHIVED") {
        const cancelled = await cancelDueSchedulesInTransaction(
          tx,
          formId,
          currentTime,
        );
        return {
          snapshotSchedules,
          processed: cancelled > 0,
          statusChanged: false,
          newStatus: foundForm.status,
          message:
            cancelled > 0
              ? "Form is archived; due schedules were cancelled"
              : "No pending schedules to process",
        };
      }

      // 未処理のスケジュールを取得（トリガー時刻が現在時刻以前のもの）
      const pendingSchedules = await tx
        .select()
        .from(formSchedule)
        .where(
          and(
            eq(formSchedule.formId, formId),
            isNull(formSchedule.processedAt),
            lte(formSchedule.triggerAt, currentTime),
          ),
        )
        .orderBy(
          asc(formSchedule.triggerAt),
          asc(formSchedule.createdAt),
          asc(formSchedule.id),
        )
        .for("update");

      if (pendingSchedules.length === 0) {
        return {
          snapshotSchedules,
          processed: false,
          statusChanged: false,
          newStatus: foundForm.status,
          message: "No pending schedules to process",
        };
      }

      let statusChanged = false;
      let currentStatus = foundForm.status;
      let newStatus = foundForm.status;
      let message = NO_SCHEDULE_CHANGES_MESSAGE;

      // 各スケジュールを処理
      for (const schedule of pendingSchedules) {
        if (schedule.action === "SWITCH_SNAPSHOT") {
          const targetVersion = schedule.snapshotVersion;
          if (targetVersion != null) {
            snapshotSchedules.push({
              id: schedule.id,
              snapshotVersion: targetVersion,
            });
            continue;
          }

          logError("SWITCH_SNAPSHOT schedule has no snapshotVersion", "api", {
            formId,
            scheduleId: schedule.id,
          });
          message = "SWITCH_SNAPSHOT schedule missing snapshotVersion; skipped";
        }

        const processedResult = await tx
          .update(formSchedule)
          .set({ processedAt: currentTime })
          .where(
            and(
              eq(formSchedule.id, schedule.id),
              isNull(formSchedule.processedAt),
            ),
          );
        if (getAffectedRows(processedResult) === 0) {
          if (message === NO_SCHEDULE_CHANGES_MESSAGE) {
            message = ALREADY_PROCESSED_MESSAGE;
          }
          continue;
        }

        if (schedule.action === "PUBLISH" && currentStatus !== "PUBLISHED") {
          await transitionPublicationStatusInTransaction(
            tx,
            formId,
            currentStatus,
            "PUBLISHED",
            schedule.triggerAt,
          );
          statusChanged = true;
          currentStatus = "PUBLISHED";
          newStatus = "PUBLISHED";
          message = "Form automatically published based on schedule";
        } else if (
          schedule.action === "UNPUBLISH" &&
          currentStatus !== "UNPUBLISHED"
        ) {
          await transitionPublicationStatusInTransaction(
            tx,
            formId,
            currentStatus,
            "UNPUBLISHED",
            schedule.triggerAt,
          );
          statusChanged = true;
          currentStatus = "UNPUBLISHED";
          newStatus = "UNPUBLISHED";
          message = "Form automatically unpublished based on schedule";
        }
      }

      return {
        snapshotSchedules,
        processed: true,
        statusChanged,
        newStatus,
        message,
      };
    });

    const { snapshotSchedules, ...scheduleResult } = result;
    let finalResult = scheduleResult;

    for (const schedule of snapshotSchedules) {
      const outcome = await db.transaction(async (tx) => {
        // Keep the same lock order as the due-schedule transaction above:
        // Form -> FormSchedule. Reversing this order lets concurrent workers
        // deadlock while one owns each row and waits for the other.
        const [lockedForm] = await tx
          .select({ id: form.id, status: form.status })
          .from(form)
          .where(eq(form.id, formId))
          .for("update")
          .limit(1);
        if (!lockedForm) throw new Error("Form not found");
        if (lockedForm.status === "ARCHIVED") {
          await cancelDueSchedulesInTransaction(tx, formId, currentTime);
          return "archived";
        }

        const scheduleCondition = eq(formSchedule.id, schedule.id);
        const processedResult = await tx
          .update(formSchedule)
          .set({ processedAt: currentTime })
          .where(and(scheduleCondition, isNull(formSchedule.processedAt)));
        if (getAffectedRows(processedResult) === 0) return "already-processed";

        try {
          await activateSnapshotInTransaction(
            tx,
            formId,
            schedule.snapshotVersion,
            { preserveDraft: true },
          );
          return "activated";
        } catch (error) {
          // Both errors are raised before activation writes anything and will
          // not go away on retry, so keep the claim instead of blocking every
          // later schedule of this form.
          if (error instanceof SnapshotNotFoundError) {
            logError("SWITCH_SNAPSHOT skipped: snapshot not found", "api", {
              formId,
              scheduleId: schedule.id,
              targetVersion: schedule.snapshotVersion,
            });
            return "unavailable";
          }
          if (error instanceof InvalidSnapshotStructureError) {
            logError(
              "SWITCH_SNAPSHOT cancelled: snapshot structure is invalid",
              "api",
              {
                formId,
                scheduleId: schedule.id,
                targetVersion: schedule.snapshotVersion,
              },
            );
            await tx
              .update(formSchedule)
              .set(cancelledScheduleValues())
              .where(scheduleCondition);
            return "unavailable";
          }
          throw error;
        }
      });

      if (outcome === "archived") {
        finalResult = {
          ...finalResult,
          processed: true,
          newStatus: "ARCHIVED",
          message: "Form is archived; due schedules were cancelled",
        };
        break;
      }

      if (outcome === "already-processed") {
        if (finalResult.message === NO_SCHEDULE_CHANGES_MESSAGE) {
          finalResult = {
            ...finalResult,
            processed: true,
            message: ALREADY_PROCESSED_MESSAGE,
          };
        }
        continue;
      }

      if (outcome === "unavailable") {
        finalResult = {
          ...finalResult,
          processed: true,
          message: `Snapshot version ${schedule.snapshotVersion} is unavailable; schedule skipped`,
        };
        continue;
      }

      finalResult = {
        ...finalResult,
        processed: true,
        message: `Snapshot switched to version ${schedule.snapshotVersion} based on schedule`,
      };
    }

    return finalResult;
  } catch (error) {
    logError("Schedule processing error", "api", {
      error: error instanceof Error ? error.message : String(error),
      formId,
      currentTime: currentTime.toISOString(),
    });
    throw error;
  }
}

/**
 * 複数のフォームのスケジュール処理を一括実行（チャンク並列処理）
 */
export async function processMultipleFormSchedules(
  formIds: string[],
  currentTime: Date = new Date(),
  batchSize = 10,
): Promise<Record<string, ScheduleProcessResult>> {
  const results: Record<string, ScheduleProcessResult> = {};
  const effectiveBatchSize = Math.max(1, batchSize);

  for (let i = 0; i < formIds.length; i += effectiveBatchSize) {
    const batch = formIds.slice(i, i + effectiveBatchSize);
    const promises = batch.map(async (id) => ({
      formId: id,
      result: await processFormSchedule(id, currentTime),
    }));

    const settled = await Promise.allSettled(promises);

    for (let j = 0; j < settled.length; j++) {
      const promise = settled[j];
      const id = batch[j];
      if (!id || !promise) continue;

      if (promise.status === "fulfilled") {
        results[id] = promise.value.result;
      } else {
        results[id] = {
          processed: false,
          statusChanged: false,
          newStatus: "DRAFT",
          message: `Error processing schedule: ${promise.reason instanceof Error ? promise.reason.message : String(promise.reason)}`,
        };
      }
    }
  }

  return results;
}

/**
 * スケジュール処理が必要なフォームを検索
 */
export async function findFormsNeedingScheduleProcessing(
  currentTime: Date = new Date(),
  limit?: number,
): Promise<string[]> {
  // トリガー時刻が現在時刻以前で未処理のスケジュールを持つフォームを検索
  const baseQuery = db
    .selectDistinct({ formId: formSchedule.formId })
    .from(formSchedule)
    .where(
      and(
        isNull(formSchedule.processedAt),
        lte(formSchedule.triggerAt, currentTime),
      ),
    );

  const schedules =
    limit && limit > 0 ? await baseQuery.limit(limit) : await baseQuery;

  return schedules.map((schedule) => schedule.formId);
}
