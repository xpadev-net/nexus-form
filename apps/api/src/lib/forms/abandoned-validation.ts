import { db } from "@nexus-form/database";
import {
  externalServiceValidationResult,
  formResponse,
} from "@nexus-form/database/schema";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { logWarn } from "../logger";
import { getValidationQueue, isValidServiceName } from "../queues";

const JOB_STATE_LOOKUP_CONCURRENCY = 5;
const EXPIRED_LEASE_AGE_MS = 60_000;

/** States after which a job can no longer update its result row. */
const DEAD_JOB_STATES = new Set(["completed", "failed", "unknown"]);

type ReleaseTarget = { responseIds: string[] } | { resultIds: string[] };

/**
 * Makes PENDING results claimable by a user-triggered retry when their
 * original job has already finished or no longer exists.
 *
 * Initially enqueued rows carry no retry lease (`nextRetryAt` is NULL), so the
 * lease-based claim treats them as active forever. A worker writes the result
 * before its job finishes, hence a row that is still PENDING with the same job
 * id after its job died is never going to be updated.
 */
export async function releaseAbandonedPendingValidations(
  formId: string,
  target: ReleaseTarget,
): Promise<void> {
  const targetIds =
    "responseIds" in target ? target.responseIds : target.resultIds;
  if (targetIds.length === 0) return;

  const rows = await db
    .select({
      id: externalServiceValidationResult.id,
      service: externalServiceValidationResult.service,
      jobId: externalServiceValidationResult.jobId,
    })
    .from(externalServiceValidationResult)
    .innerJoin(
      formResponse,
      eq(formResponse.id, externalServiceValidationResult.responseId),
    )
    .where(
      and(
        eq(formResponse.formId, formId),
        "responseIds" in target
          ? inArray(formResponse.id, targetIds)
          : inArray(externalServiceValidationResult.id, targetIds),
        eq(externalServiceValidationResult.status, "PENDING"),
        isNull(externalServiceValidationResult.nextRetryAt),
        isNotNull(externalServiceValidationResult.jobId),
      ),
    );

  const pending = [...rows];
  await Promise.all(
    Array.from({ length: JOB_STATE_LOOKUP_CONCURRENCY }, async () => {
      for (let row = pending.pop(); row; row = pending.pop()) {
        await releaseIfAbandoned(row);
      }
    }),
  );
}

async function releaseIfAbandoned(row: {
  id: string;
  service: string | null;
  jobId: string | null;
}): Promise<void> {
  const { id, service, jobId } = row;
  if (!jobId || !service || !isValidServiceName(service)) return;

  try {
    const state = await getValidationQueue(service).getJobState(jobId);
    if (!DEAD_JOB_STATES.has(state)) return;

    await db
      .update(externalServiceValidationResult)
      .set({ nextRetryAt: new Date(Date.now() - EXPIRED_LEASE_AGE_MS) })
      .where(
        and(
          eq(externalServiceValidationResult.id, id),
          eq(externalServiceValidationResult.status, "PENDING"),
          eq(externalServiceValidationResult.jobId, jobId),
          isNull(externalServiceValidationResult.nextRetryAt),
        ),
      );
  } catch (error) {
    logWarn("Failed to release abandoned validation result", "api", {
      error,
      resultId: id,
      service,
      jobId,
    });
  }
}
