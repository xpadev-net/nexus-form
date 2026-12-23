import { type Job, UnrecoverableError } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

const shutdownSignalMock = await vi.hoisted(async () => {
  const { createShutdownSignalMock } = await import(
    "../../lib/__tests__/test-helpers/shutdown-signal-mock"
  );
  return createShutdownSignalMock();
});

vi.mock("@nexus-form/database", () => ({
  db: { select: vi.fn() },
  formIntegration: {
    id: "formIntegration.id",
    formId: "formIntegration.formId",
  },
  formResponse: {
    id: "formResponse.id",
    formId: "formResponse.formId",
    submittedAt: "formResponse.submittedAt",
  },
  formSubmitOutbox: {
    effectType: "formSubmitOutbox.effectType",
    formId: "formSubmitOutbox.formId",
    responseId: "formSubmitOutbox.responseId",
    snapshotVersion: "formSubmitOutbox.snapshotVersion",
  },
}));

vi.mock("@nexus-form/database/schema", () => ({
  externalServiceValidationResult: {
    responseId: "externalServiceValidationResult.responseId",
    ruleId: "externalServiceValidationResult.ruleId",
    metadata: "externalServiceValidationResult.metadata",
    snapshotVersion: "externalServiceValidationResult.snapshotVersion",
    service: "externalServiceValidationResult.service",
    status: "externalServiceValidationResult.status",
    updatedAt: "externalServiceValidationResult.updatedAt",
    createdAt: "externalServiceValidationResult.createdAt",
  },
  fingerprintDetail: {
    componentName: "fingerprintDetail.componentName",
    componentValueHash: "fingerprintDetail.componentValueHash",
    fingerprintType: "fingerprintDetail.fingerprintType",
    responseId: "fingerprintDetail.responseId",
  },
  form: {
    plateContent: "form.plateContent",
  },
  formSnapshot: {
    plateContent: "formSnapshot.plateContent",
    structureJson: "formSnapshot.structureJson",
  },
  formStructure: {
    formId: "formStructure.formId",
    isActive: "formStructure.isActive",
    structureJson: "formStructure.structureJson",
    version: "formStructure.version",
  },
  formValidationRule: {
    id: "formValidationRule.id",
    name: "formValidationRule.name",
    providerName: "formValidationRule.providerName",
    ruleType: "formValidationRule.ruleType",
  },
}));

vi.mock("@nexus-form/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@nexus-form/shared")>();
  const responseExport = await import(
    "../../../../../packages/shared/src/response-export"
  );
  const uniquenessCalc = await import(
    "../../../../../packages/shared/src/forms/uniqueness-calculator"
  );
  return {
    ...actual,
    getUniquenessScoreRating: uniquenessCalc.getUniquenessScoreRating,
    denormalizeSpreadsheetFormulaValue:
      responseExport.denormalizeSpreadsheetFormulaValue,
    groupResponseExportValidationOutputsByResponseId:
      responseExport.groupResponseExportValidationOutputsByResponseId,
    mapRecordToSheetRow: responseExport.mapRecordToSheetRow,
    neutralizeSpreadsheetFormulaValue:
      responseExport.neutralizeSpreadsheetFormulaValue,
    extractQuestionsFromPlateContent: vi.fn().mockReturnValue([]),
  };
});

vi.mock("drizzle-orm", () => ({
  and: vi.fn((...conditions: unknown[]) => ({ conditions, type: "and" })),
  asc: vi.fn((column: unknown) => ({ column, direction: "asc" })),
  desc: vi.fn((column: unknown) => ({ column, direction: "desc" })),
  eq: vi.fn((column: unknown, value: unknown) => ({
    column,
    type: "eq",
    value,
  })),
  gte: vi.fn((column: unknown, value: unknown) => ({
    column,
    type: "gte",
    value,
  })),
  isNotNull: vi.fn((column: unknown) => ({ column, type: "isNotNull" })),
  inArray: vi.fn((column: unknown, values: unknown[]) => ({
    column,
    type: "inArray",
    values,
  })),
}));

vi.mock("../../lib/google-sheets-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../lib/google-sheets-client")>();
  return {
    ...actual,
    appendRows: vi.fn(),
    batchUpdate: vi.fn(),
    clearSheet: vi.fn(),
    readRange: vi.fn(),
    updateRange: vi.fn(),
  };
});

vi.mock("../../lib/oauth-token-store", () => ({
  getOAuthToken: vi.fn(),
  isOAuthRefreshPermanentAuthError: vi.fn(),
  refreshTokenIfNeeded: vi.fn(),
}));

vi.mock("../../lib/redis-lock", () => {
  const setIdempotencyKeyMock = vi.fn();
  return {
    deleteIdempotencyKey: vi.fn(),
    getIdempotencyKeyValue: vi.fn(),
    getIdempotencyKeyTtlMs: vi.fn(),
    setIdempotencyKey: setIdempotencyKeyMock,
    setIdempotencyKeys: vi.fn(
      async (keys: string[], ttlSeconds: number, value?: string) => {
        for (const key of keys) {
          await setIdempotencyKeyMock(key, ttlSeconds, value);
        }
      },
    ),
    withRedisLock: vi.fn(),
  };
});

vi.mock("../../lib/response-data-extractor", () => ({
  safeParseResponseData: vi.fn(),
}));

vi.mock("../../lib/shutdown-signal", () => ({
  workerShutdownSignal: shutdownSignalMock.signal,
}));

import { db, formIntegration, formResponse } from "@nexus-form/database";
import {
  extractQuestionsFromPlateContent,
  responsePayloadItemSchema,
} from "@nexus-form/shared";
import { and } from "drizzle-orm";
import {
  appendRows,
  batchUpdate,
  clearSheet,
  readRange,
  SHEETS_API_TIMEOUT_MS,
  updateRange,
} from "../../lib/google-sheets-client";
import {
  getOAuthToken,
  isOAuthRefreshPermanentAuthError,
  refreshTokenIfNeeded,
} from "../../lib/oauth-token-store";
import {
  deleteIdempotencyKey,
  getIdempotencyKeyTtlMs,
  getIdempotencyKeyValue,
  setIdempotencyKey,
  setIdempotencyKeys,
  withRedisLock,
} from "../../lib/redis-lock";
import { safeParseResponseData } from "../../lib/response-data-extractor";
import {
  DONE_IDEMPOTENCY_TTL_SECONDS,
  FULL_RESYNC_APPEND_CHUNK_SIZE,
  handleSheetsSync,
  PENDING_IDEMPOTENCY_TTL_SECONDS,
  SHEETS_SYNC_LOCK_TTL_MS,
  SHEETS_SYNC_LOCK_WAIT_TIMEOUT_MS,
} from "../sheets-sync";

const mockDb = vi.mocked(db);
const mockAnd = vi.mocked(and);
const mockExtractQuestionsFromPlateContent = vi.mocked(
  extractQuestionsFromPlateContent,
);
const mockGetIdempotencyKeyValue = vi.mocked(getIdempotencyKeyValue);
const mockGetIdempotencyKeyTtlMs = vi.mocked(getIdempotencyKeyTtlMs);
const mockSetIdempotencyKey = vi.mocked(setIdempotencyKey);
const mockSetIdempotencyKeys = vi.mocked(setIdempotencyKeys);
const mockWithRedisLock = vi.mocked(withRedisLock);
const mockGetOAuthToken = vi.mocked(getOAuthToken);
const mockIsOAuthRefreshPermanentAuthError = vi.mocked(
  isOAuthRefreshPermanentAuthError,
);
const mockRefreshTokenIfNeeded = vi.mocked(refreshTokenIfNeeded);
const mockReadRange = vi.mocked(readRange);
const mockUpdateRange = vi.mocked(updateRange);
const mockBatchUpdate = vi.mocked(batchUpdate);
const mockAppendRows = vi.mocked(appendRows);
const mockClearSheet = vi.mocked(clearSheet);
const mockDeleteIdempotencyKey = vi.mocked(deleteIdempotencyKey);
const mockSafeParseResponseData = vi.mocked(safeParseResponseData);

const INTEGRATION = {
  id: "integration-1",
  configJson: JSON.stringify({
    spreadsheetId: "spreadsheet-id",
    sheetName: "Sheet1",
  }),
  userId: "user-1",
  ownerUserId: null,
};
const RESPONSE = {
  id: "response-1",
  responseDataJson: '{"block-1":"hello"}',
  formId: "form-1",
};
const TOKEN = {
  accessToken: "access",
  refreshToken: "refresh",
  expiresAt: null,
};

function makeJob(
  data: Partial<{
    formId: string;
    integrationId: string;
    mode: "incremental" | "full";
    responseId: string;
    snapshotVersion: number;
    refreshValidationOutputs: boolean;
  }> = {},
): Job {
  const jobData = {
    formId: "form-1",
    integrationId: "integration-1",
    responseId: "response-1",
    ...data,
  };
  return {
    id: "job-1",
    data: jobData,
    updateProgress: vi.fn().mockResolvedValue(undefined),
  } as unknown as Job;
}

/** Make db.select() return results in call order. */
function setupDbSelect(...results: unknown[][]) {
  let call = 0;
  mockDb.select.mockImplementation(() => {
    const idx = call++;
    const result = results[idx] ?? [];
    const promise = Promise.resolve(result);
    return {
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue(result),
      // biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are thenable, and this mock must support direct await.
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    } as unknown as ReturnType<typeof db.select>;
  });
}

function setupHappyPathMocks() {
  mockDb.select.mockReset();
  mockGetOAuthToken.mockReset();
  mockRefreshTokenIfNeeded.mockReset();
  mockWithRedisLock.mockReset();
  mockGetIdempotencyKeyValue.mockReset();
  mockGetIdempotencyKeyTtlMs.mockReset();
  mockSetIdempotencyKey.mockReset();
  mockSetIdempotencyKeys.mockReset();
  mockReadRange.mockReset();
  mockUpdateRange.mockReset();
  mockBatchUpdate.mockReset();
  mockAppendRows.mockReset();
  mockClearSheet.mockReset();
  mockDeleteIdempotencyKey.mockReset();
  mockSafeParseResponseData.mockReset();

  // DB: integration → response → form (no plateContent)
  setupDbSelect([INTEGRATION], [RESPONSE], []);

  mockGetOAuthToken.mockResolvedValue(TOKEN as never);
  mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);

  // withRedisLock passes through to fn
  mockWithRedisLock.mockImplementation(async (_key, fn) => fn());

  mockGetIdempotencyKeyValue.mockResolvedValue(null);
  mockGetIdempotencyKeyTtlMs.mockResolvedValue(0);
  mockSetIdempotencyKey.mockResolvedValue(undefined);
  mockSetIdempotencyKeys.mockImplementation(
    async (keys: string[], ttlSeconds: number, value?: string) => {
      for (const key of keys) {
        await mockSetIdempotencyKey(key, ttlSeconds, value);
      }
    },
  );

  mockReadRange.mockResolvedValue({
    ok: true,
    data: { values: [["Response ID", "block-1"]] },
  } as never);

  mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);

  mockUpdateRange.mockResolvedValue({ ok: true } as never);
  mockBatchUpdate.mockResolvedValue({
    ok: true,
    data: { totalUpdatedRows: 1 },
  } as never);

  mockAppendRows.mockResolvedValue({
    ok: true,
    data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
  } as never);

  mockClearSheet.mockResolvedValue({
    ok: true,
    data: { clearedRange: "Sheet1!A1:Z1000000" },
  } as never);
  mockDeleteIdempotencyKey.mockResolvedValue(undefined);
}

function getInvocationCallOrder(
  mock: { mock: { invocationCallOrder: number[] } },
  index: number,
): number {
  const callOrder = mock.mock.invocationCallOrder[index];
  if (callOrder === undefined) {
    throw new Error(`Expected invocation call order at index ${index}`);
  }
  return callOrder;
}

function getFirstUpdateValues(): string[][] {
  const firstUpdate = mockUpdateRange.mock.calls[0];
  if (!firstUpdate) {
    throw new Error("Expected updateRange to be called");
  }
  return firstUpdate[1].values;
}

function getUpdateRow(values: string[][], index: number): string[] {
  const row = values[index];
  if (!row) {
    throw new Error(`Expected updateRange values row ${index}`);
  }
  return row;
}

beforeEach(() => {
  shutdownSignalMock.reset();
  vi.clearAllMocks();
  mockExtractQuestionsFromPlateContent.mockReturnValue([]);
  mockIsOAuthRefreshPermanentAuthError.mockReturnValue(false);
});

describe("handleSheetsSync — idempotency states", () => {
  it("job.data が不正な形状の場合はDBアクセス前に弾く", async () => {
    await expect(
      handleSheetsSync({
        id: "job-1",
        data: { formId: "form-1", integrationId: "integration-1" },
        updateProgress: vi.fn(),
      } as unknown as Job),
    ).rejects.toThrow();

    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it.each([
    "null",
    "42",
    "[]",
  ])("configJson が object でない場合は弾く (%s)", async (configJson) => {
    setupDbSelect([{ ...INTEGRATION, configJson }]);

    await expect(handleSheetsSync(makeJob())).rejects.toThrow(
      "Form integration configJson must be an object",
    );
    expect(mockGetOAuthToken).not.toHaveBeenCalled();
  });

  it("googleSheets config が object でない場合は弾く", async () => {
    setupDbSelect([
      {
        ...INTEGRATION,
        configJson: JSON.stringify({ googleSheets: "spreadsheet-id" }),
      },
    ]);

    await expect(handleSheetsSync(makeJob())).rejects.toThrow(
      "Google Sheets integration setting must be an object",
    );
    expect(mockGetOAuthToken).not.toHaveBeenCalled();
  });

  it("integration が job の formId に属さない場合はSheets API呼び出し前に失敗する", async () => {
    setupDbSelect([]);

    await expect(
      handleSheetsSync(
        makeJob({
          formId: "form-2",
          integrationId: "integration-1",
          responseId: "response-1",
        }),
      ),
    ).rejects.toThrow("Form integration not found: integration-1");

    expect(mockAnd).toHaveBeenCalledWith(
      { column: formIntegration.id, type: "eq", value: "integration-1" },
      { column: formIntegration.formId, type: "eq", value: "form-2" },
    );
    expect(mockGetOAuthToken).not.toHaveBeenCalled();
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it("deleted or cross-form response rows are excluded before any Sheets write", async () => {
    setupDbSelect([INTEGRATION], []);
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);

    await expect(
      handleSheetsSync(
        makeJob({
          formId: "form-2",
          integrationId: "integration-1",
          responseId: "response-1",
        }),
      ),
    ).rejects.toThrow("Form response not found: response-1");

    expect(mockAnd).toHaveBeenCalledWith(
      { column: formResponse.id, type: "eq", value: "response-1" },
      { column: formResponse.formId, type: "eq", value: "form-2" },
    );
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it("throws UnrecoverableError when the OAuth token is missing", async () => {
    setupDbSelect([INTEGRATION]);
    mockGetOAuthToken.mockResolvedValue(null);

    const job = makeJob();
    const task = handleSheetsSync(job);
    await expect(task).rejects.toThrow(UnrecoverableError);
    await expect(task).rejects.toThrow("AUTH_REQUIRED: OAuth token not found");

    expect(mockRefreshTokenIfNeeded).not.toHaveBeenCalled();
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it("throws UnrecoverableError when OAuth token refresh requires reauthorization", async () => {
    setupDbSelect([INTEGRATION]);
    const refreshError = new Error(
      "Google OAuth refresh requires reauthorization (invalid_grant, HTTP 400)",
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockRejectedValue(refreshError);
    mockIsOAuthRefreshPermanentAuthError.mockReturnValue(true);

    const job = makeJob();
    const task = handleSheetsSync(job);
    await expect(task).rejects.toThrow(UnrecoverableError);
    await expect(task).rejects.toThrow(
      "AUTH_REQUIRED: OAuth token refresh failed: Google OAuth refresh requires reauthorization (invalid_grant, HTTP 400)",
    );

    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it("keeps retryable OAuth token refresh failures retryable", async () => {
    setupDbSelect([INTEGRATION]);
    const refreshError = new Error("Google token refresh failed: 503");
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockRejectedValue(refreshError);

    let caught: unknown;
    try {
      await handleSheetsSync(makeJob());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(refreshError);
    expect(caught).not.toBeInstanceOf(UnrecoverableError);
    expect(mockIsOAuthRefreshPermanentAuthError).toHaveBeenCalledWith(
      refreshError,
    );
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it('returns {skipped, reason:"duplicate"} when idempotency key is "done"', async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue("done");

    const result = await handleSheetsSync(makeJob());

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).not.toHaveBeenCalled();
    expect(mockDb.select).toHaveBeenCalledTimes(6);
  });

  it('waits out a stale "pending" idempotency key under the integration lock and writes without BullMQ retry', async () => {
    setupHappyPathMocks();
    let lockReleased = false;
    mockWithRedisLock.mockImplementationOnce(async (_key, fn) => {
      const result = await fn();
      lockReleased = true;
      return result;
    });
    mockGetIdempotencyKeyValue
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce(null);
    mockReadRange.mockResolvedValueOnce({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    mockAppendRows.mockImplementationOnce(async () => {
      expect(lockReleased).toBe(false);
      return {
        ok: true,
        data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
      } as never;
    });

    const result = await handleSheetsSync(makeJob());

    expect(result).toMatchObject({
      ok: true,
      provider: "google-sheets",
      updatedRows: 1,
    });
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    );
    expect(mockWithRedisLock).toHaveBeenCalledTimes(1);
    expect(lockReleased).toBe(true);
  });

  it('does not poll Google Sheets while the "pending" idempotency key is still live', async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce(null);
    mockGetIdempotencyKeyTtlMs
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);

    const result = await handleSheetsSync(makeJob());

    expect(result).toMatchObject({
      ok: true,
      provider: "google-sheets",
      updatedRows: 1,
    });
    expect(mockGetIdempotencyKeyTtlMs).toHaveBeenCalledTimes(2);
    expect(mockReadRange).toHaveBeenCalledTimes(2);
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockWithRedisLock).toHaveBeenCalledTimes(1);
  });

  it('returns duplicate without reading Sheets when a live "pending" key becomes "done"', async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce("done");
    mockGetIdempotencyKeyTtlMs.mockResolvedValueOnce(1);

    const result = await handleSheetsSync(makeJob());

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockGetIdempotencyKeyTtlMs).toHaveBeenCalledOnce();
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).not.toHaveBeenCalled();
    expect(mockWithRedisLock).toHaveBeenCalledOnce();
  });

  it('fails closed when the expired "pending" idempotency sheet check fails', async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce(null);
    mockReadRange.mockResolvedValueOnce({
      ok: false,
      error: { code: "internal", message: "Sheets unavailable" },
    } as never);

    await expect(handleSheetsSync(makeJob())).rejects.toThrow(
      "Failed to read sheet for idempotency check",
    );
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    );
  });

  it('throws when the expired "pending" idempotency sheet check requires auth', async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce(null);
    mockReadRange.mockResolvedValueOnce({
      ok: false,
      error: { code: "unauthorized", message: "invalid credentials" },
    } as never);

    const job = makeJob();
    const task = handleSheetsSync(job);
    await expect(task).rejects.toThrow(UnrecoverableError);
    await expect(task).rejects.toThrow(
      "AUTH_REQUIRED: read sheet for idempotency check: invalid credentials",
    );

    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    );
  });

  it('promotes "pending" to "done" when the response row already exists', async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce(null);
    // First readRange call: header row (range !1:1)
    // Second readRange call: responseId column (range !A:A) — column A = "Response ID"
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID", "block-1"]],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-1"], ["other-response"]],
        },
      } as never);

    const result = await handleSheetsSync(makeJob());

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
    expect(mockReadRange).toHaveBeenCalledTimes(2);
    expect(mockReadRange).toHaveBeenNthCalledWith(1, TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:2",
    });
    expect(mockReadRange).toHaveBeenNthCalledWith(2, TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!A:A",
    });
    expect(mockDb.select).toHaveBeenCalledTimes(6);
  });

  it("skips append when the idempotency key expired but the response row already exists", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    // First readRange call: header row (range !1:1)
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID", "block-1"]],
        },
      } as never)
      // Second readRange call: responseId column (range !A:A)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-1"], ["other-response"]],
        },
      } as never);

    const result = await handleSheetsSync(makeJob());

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).toHaveBeenCalledTimes(2);
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    );
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
    expect(mockReadRange).toHaveBeenCalledTimes(2);
    expect(mockReadRange).toHaveBeenNthCalledWith(1, TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:2",
    });
    expect(mockReadRange).toHaveBeenNthCalledWith(2, TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!A:A",
    });
    expect(getInvocationCallOrder(mockSetIdempotencyKey, 0)).toBeLessThan(
      getInvocationCallOrder(mockReadRange, 0),
    );
  });

  it("returns stale when a validation refresh job cannot resolve a snapshot version", async () => {
    setupHappyPathMocks();
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID", "block-1", "Uniqueness Score"]],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-1"]],
        },
      } as never);
    mockUpdateRange.mockResolvedValueOnce({
      ok: true,
      data: { updatedRange: "Sheet1!A2:C2", updatedRows: 1 },
    } as never);

    const result = await handleSheetsSync(
      makeJob({ refreshValidationOutputs: true }),
    );

    expect(result).toMatchObject({
      ok: true,
      reason: "stale",
      provider: "google-sheets",
      mode: "incremental",
      processed: 1,
      total: 1,
      skipped: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockUpdateRange).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).not.toHaveBeenCalled();
  });

  it("refreshes an existing Sheets row using the submitted snapshot when the validation refresh job is versionless", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    setupDbSelect(
      [INTEGRATION],
      [RESPONSE],
      [{ snapshotVersion: 7 }],
      [{ structureJson: JSON.stringify({ settings: {} }), version: 7 }],
    );
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [
            ["Response ID", "block-1", "Uniqueness Score", "Legacy validation"],
          ],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-1"]],
        },
      } as never);
    mockUpdateRange.mockResolvedValueOnce({
      ok: true,
      data: { updatedRange: "Sheet1!A2:C2", updatedRows: 1 },
    } as never);

    const result = await handleSheetsSync(
      makeJob({ refreshValidationOutputs: true }),
    );

    expect(result).toMatchObject({
      ok: true,
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
      skipped: 0,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockUpdateRange).toHaveBeenCalledTimes(1);
    expect(mockUpdateRange).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rangeA1: "Sheet1!A2:D2",
        values: [["response-1", "hello", expect.any(String), ""]],
      }),
    );
  });

  it("detects duplicate rows when a formula-like response ID was neutralized in Sheets", async () => {
    setupHappyPathMocks();
    setupDbSelect([INTEGRATION], [{ ...RESPONSE, id: "=response-1" }], []);
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [
            [
              "Response ID",
              "Respondent UUID",
              "Submitted At",
              "Updated At",
              "Country Code",
              "UA UUID",
              "Uniqueness Score",
              "block-1",
            ],
            [
              "回答ID",
              "回答者UUID",
              "送信日時",
              "更新日時",
              "国コード",
              "UA UUID",
              "ユニーク度スコア",
              "ユニーク度評価",
              "block-1",
            ],
          ],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["回答ID"], ["'=response-1"]],
        },
      } as never);

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        responseId: "=response-1",
      }),
    );

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:=response-1",
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
  });

  it("fails closed when the pre-append idempotency sheet check fails", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockReadRange.mockResolvedValueOnce({
      ok: false,
      error: { code: "internal", message: "Sheets unavailable" },
    } as never);

    await expect(handleSheetsSync(makeJob())).rejects.toThrow(
      "Failed to read sheet for idempotency check",
    );
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    );
  });

  it("pending idempotency key 設定後の shutdown AbortError は Sheets を読まずに再スローする", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockImplementationOnce(async () => {
      shutdownSignalMock.abort(
        new DOMException("Worker shutdown", "AbortError"),
      );
    });

    await expect(handleSheetsSync(makeJob())).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    );
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockUpdateRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it("fails closed when the idempotency column read fails after header succeeds", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    // First call (header !1:1): succeeds, responseId at column 0
    mockReadRange.mockResolvedValueOnce({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    // Second call (column !A:A): fails
    mockReadRange.mockResolvedValueOnce({
      ok: false,
      error: { code: "internal", message: "Column unavailable" },
    } as never);

    await expect(handleSheetsSync(makeJob())).rejects.toThrow(
      "Failed to read sheet column for idempotency check",
    );
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    );
  });

  it("writes the row and promotes key to done when idempotency key is null", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);

    const result = await handleSheetsSync(makeJob());

    expect(result).toMatchObject({
      ok: true,
      provider: "google-sheets",
      jobId: "job-1",
      updatedRange: "Sheet1!A2",
      updatedRows: 1,
    });
    expect(mockAppendRows).toHaveBeenCalledOnce();

    // "pending" must be set before any Sheets API call in the write path.
    const [firstCall, secondCall] = mockSetIdempotencyKey.mock.calls;
    expect(firstCall).toEqual([
      "sheets-written:integration-1:response-1",
      PENDING_IDEMPOTENCY_TTL_SECONDS,
      "pending",
    ]);
    // "done" must be set AFTER appendRows (second setIdempotencyKey call)
    expect(secondCall).toEqual([
      "sheets-written:integration-1:response-1",
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    ]);
    // Verify ordering: pending → read sheet → appendRows → done
    expect(getInvocationCallOrder(mockSetIdempotencyKey, 0)).toBeLessThan(
      getInvocationCallOrder(mockReadRange, 0),
    );
    expect(getInvocationCallOrder(mockReadRange, 0)).toBeLessThan(
      getInvocationCallOrder(mockAppendRows, 0),
    );
    expect(getInvocationCallOrder(mockAppendRows, 0)).toBeLessThan(
      getInvocationCallOrder(mockSetIdempotencyKey, 1),
    );
  });

  it("writes the calculated uniqueness score into the sheet row", async () => {
    setupDbSelect(
      [INTEGRATION],
      [RESPONSE],
      [],
      [{ id: "response-1" }, { id: "response-2" }],
      [
        {
          responseId: "response-1",
          componentName: "canvas",
          componentValueHash: "same-hash",
          fingerprintType: "browser",
        },
        {
          responseId: "response-2",
          componentName: "canvas",
          componentValueHash: "same-hash",
          fingerprintType: "browser",
        },
      ],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        values: [["Response ID", "block-1", "ユニーク度スコア"]],
      }),
    );
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-1", "hello", "0.0000"]],
      }),
    );
  });

  it("keeps provider-qualified fingerprint components distinct when calculating uniqueness", async () => {
    setupDbSelect(
      [INTEGRATION],
      [RESPONSE],
      [],
      [{ id: "response-1" }, { id: "response-2" }],
      [
        {
          responseId: "response-1",
          componentName: "canvas",
          componentValueHash: "browser-canvas-hash",
          fingerprintType: "browser",
        },
        {
          responseId: "response-1",
          componentName: "canvas",
          componentValueHash: "fingerprintjs-canvas-hash-a",
          fingerprintType: "fingerprintjs",
        },
        {
          responseId: "response-2",
          componentName: "canvas",
          componentValueHash: "browser-canvas-hash",
          fingerprintType: "browser",
        },
        {
          responseId: "response-2",
          componentName: "canvas",
          componentValueHash: "fingerprintjs-canvas-hash-b",
          fingerprintType: "fingerprintjs",
        },
      ],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-1", "hello", "0.5000"]],
      }),
    );
  });

  it("updates existing sheet rows with recalculated uniqueness scores before appending", async () => {
    setupDbSelect(
      [INTEGRATION],
      [{ ...RESPONSE, id: "response-2" }],
      [],
      [{ id: "response-1" }, { id: "response-2" }],
      [
        {
          responseId: "response-1",
          componentName: "canvas",
          componentValueHash: "same-hash",
          fingerprintType: "browser",
        },
        {
          responseId: "response-2",
          componentName: "canvas",
          componentValueHash: "same-hash",
          fingerprintType: "browser",
        },
      ],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID", "ユニーク度スコア", "block-1"]],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-1"], ["missing-response"]],
        },
      } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockBatchUpdate.mockResolvedValue({
      ok: true,
      data: { totalUpdatedRows: 1 },
    } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A3", updatedRows: 1 },
    } as never);

    await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        responseId: "response-2",
      }),
    );

    expect(mockBatchUpdate).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      data: [
        {
          rangeA1: "Sheet1!B2:B2",
          values: [["0.0000"]],
        },
      ],
    });
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-2", "0.0000", "hello"]],
      }),
    );
  });

  it("updates existing sheet score rows when formula-like response IDs were neutralized", async () => {
    setupDbSelect(
      [INTEGRATION],
      [{ ...RESPONSE, id: "response-2" }],
      [],
      [{ id: "=response-1" }, { id: "response-2" }],
      [
        {
          responseId: "=response-1",
          componentName: "canvas",
          componentValueHash: "same-hash",
          fingerprintType: "browser",
        },
        {
          responseId: "response-2",
          componentName: "canvas",
          componentValueHash: "same-hash",
          fingerprintType: "browser",
        },
      ],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID", "ユニーク度スコア", "block-1"]],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["'=response-1"], ["missing-response"]],
        },
      } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockBatchUpdate.mockResolvedValue({
      ok: true,
      data: { totalUpdatedRows: 1 },
    } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A3", updatedRows: 1 },
    } as never);

    await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        responseId: "response-2",
      }),
    );

    expect(mockBatchUpdate).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      data: [
        {
          rangeA1: "Sheet1!B2:B2",
          values: [["0.0000"]],
        },
      ],
    });
  });

  it("leaves the uniqueness score blank when the calculation scope is exceeded", async () => {
    setupDbSelect(
      [INTEGRATION],
      [RESPONSE],
      [],
      Array.from({ length: 5001 }, (_, index) => ({
        id: `response-${index}`,
      })),
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID", "ユニーク度スコア", "block-1"]],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-0"]],
        },
      } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-1", "", "hello"]],
      }),
    );
    expect(mockUpdateRange).not.toHaveBeenCalled();
    // +1 vs. the base 6: the incremental piggyback candidate lookup added by issue 688.
    expect(mockDb.select).toHaveBeenCalledTimes(7);
  });

  it("does not throw when best-effort done promotion fails", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    // First call (pending) succeeds; second call (done) rejects
    mockSetIdempotencyKey
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Redis unavailable"));

    const result = await handleSheetsSync(makeJob());

    expect(result).toMatchObject({ ok: true, provider: "google-sheets" });
    expect(mockSetIdempotencyKey).toHaveBeenCalledTimes(2);
  });
});

describe("handleSheetsSync — write path", () => {
  it("full mode throws an error when any prepared response is not ready", async () => {
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: "invalid-json-content",
        },
      ],
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: "invalid-json-content",
        },
      ],
      [{ id: "response-1" }],
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => await fn());
    mockSafeParseResponseData.mockReturnValue(null);

    const job = makeJob({
      formId: "form-1",
      integrationId: "integration-1",
      mode: "full",
      responseId: "response-1",
    });

    await expect(handleSheetsSync(job as never)).rejects.toThrow(
      "Full sheets sync aborted for integration integration-1: incomplete response preparation",
    );
    expect(mockClearSheet).not.toHaveBeenCalled();
  });

  it("full mode propagates Redis idempotency key deletion errors", async () => {
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
      ],
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
      ],
      [{ id: "response-1" }],
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => await fn());
    mockSafeParseResponseData.mockReturnValue({ "block-1": "first" });
    mockClearSheet.mockResolvedValueOnce({
      ok: true,
      data: { clearedRange: "Sheet1!1:1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockImplementationOnce(async () => {
      throw new Error("Redis connection dropped");
    });

    const job = makeJob({
      formId: "form-1",
      integrationId: "integration-1",
      mode: "full",
      responseId: "response-1",
    });

    await expect(handleSheetsSync(job as never)).rejects.toThrow(
      "Redis connection dropped",
    );
    expect(mockClearSheet).not.toHaveBeenCalled();
  });

  it("full mode writes responses that arrived before it got the lock", async () => {
    const first = {
      ...RESPONSE,
      id: "response-1",
      responseDataJson: '{"block-1":"first"}',
    };
    const late = { ...first, id: "response-late" };
    setupHappyPathMocks();
    setupDbSelect(
      [INTEGRATION],
      [first],
      [],
      // active form structure lookup
      [],
      // read again inside the lock: another response has arrived
      [first, late],
      [{ id: "response-1" }, { id: "response-late" }],
      [],
    );
    let selectsBeforeLock = 0;
    mockWithRedisLock.mockImplementationOnce(async (_key, fn) => {
      selectsBeforeLock = mockDb.select.mock.calls.length;
      return await fn();
    });
    mockClearSheet.mockResolvedValue({ ok: true, data: {} } as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-1",
      }) as never,
    );

    // integration, first read, plate content and form structure only: the
    // second read must happen while the lock is held.
    expect(selectsBeforeLock).toBe(4);
    expect(result).toMatchObject({ total: 2 });
    expect(mockAppendRows.mock.calls[0]?.[1].rows).toHaveLength(2);
  });

  it("full mode clears the sheet and rewrites all historical responses", async () => {
    setupDbSelect(
      // 1. formIntegration lookup
      [INTEGRATION],
      // 2. full-mode target response query, ordered by submittedAt/id
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
        {
          ...RESPONSE,
          id: "response-2",
          responseDataJson: '{"block-1":"second"}',
        },
      ],
      // 3. plate content lookup
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
        {
          ...RESPONSE,
          id: "response-2",
          responseDataJson: '{"block-1":"second"}',
        },
      ],
      // 4. uniqueness-score cohort query, using the same stable order
      [{ id: "response-1" }, { id: "response-2" }],
      // 5. fingerprint detail query for the cohort
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    let lockReleased = false;
    mockWithRedisLock.mockImplementation(async (_key, fn) => {
      const result = await fn();
      lockReleased = true;
      return result;
    });
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockClearSheet.mockResolvedValue({
      ok: true,
      data: { clearedRange: "Sheet1!A1:Z1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockResolvedValue(undefined);
    mockSafeParseResponseData.mockImplementation((json) => {
      const parsed: unknown = JSON.parse(String(json));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as never)
        : null;
    });
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockImplementation(async () => {
      expect(lockReleased).toBe(false);
      return {
        ok: true,
        data: { updatedRange: "Sheet1!A2", updatedRows: 2 },
      } as never;
    });

    const job = makeJob({
      formId: "form-1",
      integrationId: "integration-1",
      mode: "full",
      responseId: "response-1",
    });

    const result = await handleSheetsSync(job);

    expect(result).toEqual({
      ok: true,
      provider: "google-sheets",
      jobId: "job-1",
      mode: "full",
      processed: 2,
      total: 2,
      skipped: 0,
      updatedRange: "Sheet1!A2",
      updatedRows: 2,
    });
    expect(mockClearSheet).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      sheetName: "Sheet1",
    });
    expect(mockDeleteIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
    );
    expect(mockDeleteIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-2",
    );
    // The bulk resync path builds every row in memory and never re-reads the
    // sheet — the per-response idempotency reads this replaces are redundant
    // because the sheet was just cleared and nothing else can write to it
    // while the integration lock is held.
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockWithRedisLock).toHaveBeenCalledOnce();
    expect(mockWithRedisLock).toHaveBeenCalledWith(
      "sheets-sync:integration-1",
      expect.any(Function),
      expect.objectContaining({
        ttlMs: SHEETS_SYNC_LOCK_TTL_MS * 2,
        waitTimeoutMs:
          SHEETS_SYNC_LOCK_WAIT_TIMEOUT_MS + SHEETS_SYNC_LOCK_TTL_MS,
      }),
    );
    expect(mockUpdateRange).toHaveBeenCalledOnce();
    expect(mockUpdateRange).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rangeA1: "Sheet1!1:2",
        values: [
          [
            "Response ID",
            "Respondent UUID",
            "Submitted At",
            "Updated At",
            "Country Code",
            "Uniqueness Score",
            "Uniqueness Rating",
            "block-1",
          ],
          [
            "回答ID",
            "回答者UUID",
            "送信日時",
            "更新日時",
            "国コード",
            "ユニーク度スコア",
            "ユニーク度評価",
            "block-1",
          ],
        ],
      }),
    );
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [
          ["response-1", "", "", "", "", "1.0000", "高", "first"],
          ["response-2", "", "", "", "", "1.0000", "高", "second"],
        ],
      }),
    );
    expect(mockSetIdempotencyKeys).toHaveBeenCalledWith(
      [
        "sheets-written:integration-1:response-1",
        "sheets-written:integration-1:response-2",
      ],
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
    expect(mockDb.select).toHaveBeenCalledTimes(8);
    expect(lockReleased).toBe(true);
    expect(job.updateProgress).toHaveBeenLastCalledWith({
      processed: 2,
      stage: 100,
      total: 2,
    });
  });

  it("full mode excludes response ids absent from the current FormResponse set", async () => {
    setupDbSelect(
      // 1. formIntegration lookup
      [INTEGRATION],
      // 2. full-mode target response query; deleted response rows are absent
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
        {
          ...RESPONSE,
          id: "response-3",
          responseDataJson: '{"block-1":"third"}',
        },
      ],
      // 3. plate content lookup
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
        {
          ...RESPONSE,
          id: "response-3",
          responseDataJson: '{"block-1":"third"}',
        },
      ],
      // 4. uniqueness-score cohort query, using only current response ids
      [{ id: "response-1" }, { id: "response-3" }],
      // 5. fingerprint detail query for the cohort
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockClearSheet.mockResolvedValue({
      ok: true,
      data: { clearedRange: "Sheet1!A1:Z1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockResolvedValue(undefined);
    mockSafeParseResponseData.mockImplementation((json) => {
      const parsed: unknown = JSON.parse(String(json));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as never)
        : null;
    });
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 2 },
    } as never);

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-1",
      }),
    );

    expect(result).toMatchObject({
      mode: "full",
      processed: 2,
      skipped: 0,
      total: 2,
    });
    expect(mockClearSheet).toHaveBeenCalledOnce();
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).toHaveBeenCalledOnce();
    const appendedRows = mockAppendRows.mock.calls.flatMap(
      ([, params]) => params.rows,
    );
    expect(appendedRows).toEqual([
      ["response-1", "", "", "", "", "1.0000", "高", "first"],
      ["response-3", "", "", "", "", "1.0000", "高", "third"],
    ]);
    expect(appendedRows.flat()).not.toContain("response-deleted");
  });

  describe("uniqueness scoring of many responses", () => {
    /** ロック取得直後に予約した処理を、スコア計算の途中で割り込ませる */
    function setupScoring(onNextTick: () => void) {
      const responses = Array.from({ length: 60 }, (_, i) => ({
        ...RESPONSE,
        id: `response-${i}`,
        responseDataJson: "{}",
      }));
      setupHappyPathMocks();
      setupDbSelect(
        [INTEGRATION],
        responses,
        [],
        // active form structure lookup
        [],
        // read again inside the lock
        responses,
        responses.map((response) => ({ id: response.id })),
        [],
      );
      mockWithRedisLock.mockImplementationOnce(async (_key, fn) => {
        setImmediate(onNextTick);
        return await fn();
      });
      mockUpdateRange.mockResolvedValue({ ok: true } as never);
      return makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-0",
      }) as never;
    }

    it("lets other callbacks run before it finishes", async () => {
      let ran = false;
      let ranBeforeClear = false;
      const job = setupScoring(() => {
        ran = true;
      });
      mockClearSheet.mockImplementation(async () => {
        ranBeforeClear = ran;
        return { ok: true, data: {} } as never;
      });

      await handleSheetsSync(job);

      expect(ranBeforeClear).toBe(true);
    });

    it("stops before writing the sheet when the worker shuts down", async () => {
      const job = setupScoring(() => {
        shutdownSignalMock.abort(
          new DOMException("Worker shutdown", "AbortError"),
        );
      });

      await expect(handleSheetsSync(job)).rejects.toThrow("Worker shutdown");
      expect(mockClearSheet).not.toHaveBeenCalled();
      expect(mockAppendRows).not.toHaveBeenCalled();
    });
  });

  it("full mode batches appends across multiple chunks when response count exceeds the chunk size", async () => {
    const responseCount = FULL_RESYNC_APPEND_CHUNK_SIZE + 5;
    const responses = Array.from({ length: responseCount }, (_, i) => ({
      ...RESPONSE,
      id: `response-${i}`,
      responseDataJson: "{}",
    }));
    const cohort = responses.map((response) => ({ id: response.id }));

    setupDbSelect(
      [INTEGRATION],
      responses,
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      responses,
      cohort,
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockClearSheet.mockResolvedValue({
      ok: true,
      data: { clearedRange: "Sheet1!A1:Z1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockResolvedValue(undefined);
    mockSafeParseResponseData.mockReturnValue({} as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);

    let appendCallCount = 0;
    mockAppendRows.mockImplementation(async (_token, params) => {
      appendCallCount += 1;
      return {
        ok: true,
        data: {
          updatedRange: `Sheet1!A${appendCallCount}`,
          updatedRows: params.rows.length,
        },
      } as never;
    });

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-0",
      }),
    );

    const expectedChunkCount = Math.ceil(
      responseCount / FULL_RESYNC_APPEND_CHUNK_SIZE,
    );
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).toHaveBeenCalledTimes(expectedChunkCount);
    for (const [, params] of mockAppendRows.mock.calls) {
      expect(params.rows.length).toBeLessThanOrEqual(
        FULL_RESYNC_APPEND_CHUNK_SIZE,
      );
    }
    expect(result).toMatchObject({
      mode: "full",
      processed: responseCount,
      total: responseCount,
      skipped: 0,
      updatedRows: responseCount,
    });
  });

  it("full mode sends exactly one append call when response count equals the chunk size", async () => {
    const responseCount = FULL_RESYNC_APPEND_CHUNK_SIZE;
    const responses = Array.from({ length: responseCount }, (_, i) => ({
      ...RESPONSE,
      id: `response-${i}`,
      responseDataJson: "{}",
    }));
    const cohort = responses.map((response) => ({ id: response.id }));

    setupDbSelect(
      [INTEGRATION],
      responses,
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      responses,
      cohort,
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockClearSheet.mockResolvedValue({
      ok: true,
      data: { clearedRange: "Sheet1!A1:Z1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockResolvedValue(undefined);
    mockSafeParseResponseData.mockReturnValue({} as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: responseCount },
    } as never);

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-0",
      }),
    );

    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: expect.arrayContaining([expect.any(Array)]),
      }),
    );
    expect(mockAppendRows.mock.calls[0]?.[1].rows).toHaveLength(responseCount);
    expect(result).toMatchObject({
      processed: responseCount,
      total: responseCount,
      skipped: 0,
      updatedRows: responseCount,
    });
  });

  it("full mode writes a single ready response via the bulk path", async () => {
    setupDbSelect(
      [INTEGRATION],
      [{ ...RESPONSE, id: "response-1", responseDataJson: "{}" }],
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      [{ ...RESPONSE, id: "response-1", responseDataJson: "{}" }],
      [{ id: "response-1" }],
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockClearSheet.mockResolvedValue({
      ok: true,
      data: { clearedRange: "Sheet1!A1:Z1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockResolvedValue(undefined);
    mockSafeParseResponseData.mockReturnValue({} as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-1",
      }),
    );

    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockSetIdempotencyKeys).toHaveBeenCalledWith(
      ["sheets-written:integration-1:response-1"],
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
    expect(result).toEqual({
      ok: true,
      provider: "google-sheets",
      jobId: "job-1",
      mode: "full",
      processed: 1,
      total: 1,
      skipped: 0,
      updatedRange: "Sheet1!A2",
      updatedRows: 1,
    });
  });

  it("retries a full resync from scratch after a chunked append fails midway", async () => {
    const responseCount = FULL_RESYNC_APPEND_CHUNK_SIZE + 5;
    const responses = Array.from({ length: responseCount }, (_, i) => ({
      ...RESPONSE,
      id: `response-${i}`,
      responseDataJson: "{}",
    }));
    const cohort = responses.map((response) => ({ id: response.id }));

    setupDbSelect(
      [INTEGRATION],
      responses,
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      responses,
      cohort,
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockClearSheet.mockResolvedValue({
      ok: true,
      data: { clearedRange: "Sheet1!A1:Z1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockResolvedValue(undefined);
    mockSafeParseResponseData.mockReturnValue({} as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);

    // First attempt: the second chunk hits a rate limit and the whole job
    // throws, simulating BullMQ retrying the job from scratch.
    mockAppendRows
      .mockResolvedValueOnce({
        ok: true,
        data: {
          updatedRange: "Sheet1!A2",
          updatedRows: FULL_RESYNC_APPEND_CHUNK_SIZE,
        },
      } as never)
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "rateLimit", message: "quota exceeded" },
      } as never);

    const job = makeJob({
      formId: "form-1",
      integrationId: "integration-1",
      mode: "full",
      responseId: "response-0",
    });
    await expect(handleSheetsSync(job)).rejects.toThrow(
      "Google Sheets API rate limit",
    );
    expect(mockClearSheet).toHaveBeenCalledOnce();

    // Retry: shouldClearSheet is recomputed as true again, so the sheet is
    // re-cleared and every idempotency key is deleted again before the
    // batch is rebuilt and appended from scratch — no duplicate rows.
    setupDbSelect(
      [INTEGRATION],
      responses,
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      responses,
      cohort,
      [],
    );
    mockAppendRows.mockReset();
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: {
        updatedRange: "Sheet1!A2",
        updatedRows: FULL_RESYNC_APPEND_CHUNK_SIZE,
      },
    } as never);

    const retryResult = await handleSheetsSync(job);

    expect(mockClearSheet).toHaveBeenCalledTimes(2);
    expect(mockDeleteIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-0",
    );
    expect(retryResult).toMatchObject({
      processed: responseCount,
      total: responseCount,
      skipped: 0,
    });
  });

  it("keeps earlier rows correctly positioned when a later response introduces a new column", async () => {
    setupDbSelect(
      // 1. formIntegration lookup
      [INTEGRATION],
      // 2. full-mode target response query; response-2 answers a question
      // response-1 never saw, growing the header set mid-batch
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
        {
          ...RESPONSE,
          id: "response-2",
          responseDataJson: '{"block-2":"second-field"}',
        },
      ],
      // 3. plate content lookup
      [],
      // active form structure lookup
      [],
      // full-mode targets are read again inside the lock
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
        {
          ...RESPONSE,
          id: "response-2",
          responseDataJson: '{"block-2":"second-field"}',
        },
      ],
      // 4. uniqueness-score cohort query
      [{ id: "response-1" }, { id: "response-2" }],
      // 5. fingerprint detail query for the cohort
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockClearSheet.mockResolvedValue({
      ok: true,
      data: { clearedRange: "Sheet1!A1:Z1000000" },
    } as never);
    mockDeleteIdempotencyKey.mockResolvedValue(undefined);
    mockSafeParseResponseData.mockImplementation((json) => {
      const parsed: unknown = JSON.parse(String(json));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as never)
        : null;
    });
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 2 },
    } as never);

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-1",
      }),
    );

    // The final header row reflects every column discovered across the
    // whole batch, in discovery order (block-1 from response-1, then
    // block-2 introduced by response-2).
    expect(mockUpdateRange).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rangeA1: "Sheet1!1:2",
        values: [
          [
            "Response ID",
            "Respondent UUID",
            "Submitted At",
            "Updated At",
            "Country Code",
            "Uniqueness Score",
            "Uniqueness Rating",
            "block-1",
            "block-2",
          ],
          [
            "回答ID",
            "回答者UUID",
            "送信日時",
            "更新日時",
            "国コード",
            "ユニーク度スコア",
            "ユニーク度評価",
            "block-1",
            "block-2",
          ],
        ],
      }),
    );
    // response-1's row was built before block-2 existed, so it stays a
    // shorter (7-column) array rather than being retroactively padded;
    // Sheets treats the missing trailing cell as blank, which is exactly
    // correct since response-1 never answered that question. response-2's
    // row has an explicit blank in the block-1 slot (it didn't answer that
    // question either) and its own value in the newly-appended block-2 slot.
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [
          ["response-1", "", "", "", "", "1.0000", "高", "first"],
          ["response-2", "", "", "", "", "1.0000", "高", "", "second-field"],
        ],
      }),
    );
    expect(result).toMatchObject({
      processed: 2,
      total: 2,
      skipped: 0,
    });
  });

  it("full mode uses a non-leading response job only for that response", async () => {
    setupDbSelect(
      // 1. formIntegration lookup
      [INTEGRATION],
      // 2. full-mode target response query; response-2 is not the batch owner
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: '{"block-1":"first"}',
        },
        {
          ...RESPONSE,
          id: "response-2",
          responseDataJson: '{"block-1":"second"}',
        },
      ],
      // 3. plate content lookup
      [],
      // 4. uniqueness-score cohort query, using the same stable order
      [{ id: "response-1" }, { id: "response-2" }],
      // 5. fingerprint detail query for the cohort
      [],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    mockSafeParseResponseData.mockImplementation((json) => {
      const parsed: unknown = JSON.parse(String(json));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as never)
        : null;
    });
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        mode: "full",
        responseId: "response-2",
      }),
    );

    expect(result).toEqual({
      ok: true,
      provider: "google-sheets",
      jobId: "job-1",
      mode: "full",
      processed: 1,
      total: 1,
      skipped: 0,
      updatedRange: "Sheet1!A2",
      updatedRows: 1,
    });
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-2", "second", "1.0000"]],
      }),
    );
    expect(mockDb.select).toHaveBeenCalledTimes(7);
  });

  it("uses withRedisLock on the integration key", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);

    await handleSheetsSync(makeJob());

    // Lock TTL covers a pending-idempotency wait plus one Sheets critical section.
    expect(PENDING_IDEMPOTENCY_TTL_SECONDS).toBe(210);
    expect(SHEETS_SYNC_LOCK_TTL_MS).toBe(390_000);
    expect(SHEETS_SYNC_LOCK_WAIT_TIMEOUT_MS).toBe(395_000);
    expect(PENDING_IDEMPOTENCY_TTL_SECONDS).toBeGreaterThan(
      Math.ceil(
        (SHEETS_SYNC_LOCK_TTL_MS - PENDING_IDEMPOTENCY_TTL_SECONDS * 1000) /
          1000,
      ),
    );
    expect(mockWithRedisLock).toHaveBeenCalledWith(
      "sheets-sync:integration-1",
      expect.any(Function),
      expect.objectContaining({
        ttlMs: SHEETS_SYNC_LOCK_TTL_MS,
        waitTimeoutMs: SHEETS_SYNC_LOCK_WAIT_TIMEOUT_MS,
      }),
    );
  });

  it("keeps the integration lock alive through the maximum Sheets API calls", async () => {
    setupHappyPathMocks();
    setupDbSelect(
      [INTEGRATION],
      [RESPONSE],
      [],
      [{ id: "response-1" }, { id: "other-response" }],
      [],
    );
    mockGetIdempotencyKeyValue.mockResolvedValue(null);

    let elapsedMs = 0;
    let lockExpiresAtMs = 0;
    mockWithRedisLock.mockImplementationOnce(async (_key, fn, options) => {
      if (options?.ttlMs === undefined) {
        throw new Error("Expected sheets sync lock TTL");
      }
      lockExpiresAtMs = elapsedMs + options.ttlMs;
      const result = await fn();
      expect(elapsedMs).toBeLessThan(lockExpiresAtMs);
      return result;
    });

    const consumeSheetsApiTimeout = () => {
      expect(elapsedMs).toBeLessThan(lockExpiresAtMs);
      elapsedMs += SHEETS_API_TIMEOUT_MS;
      expect(elapsedMs).toBeLessThan(lockExpiresAtMs);
    };

    mockReadRange.mockImplementation(async (_token, params) => {
      consumeSheetsApiTimeout();
      if (params.rangeA1 === "Sheet1!1:1") {
        return {
          ok: true,
          data: { values: [["Response ID"]] },
        } as never;
      }
      return {
        ok: true,
        data: { values: [["Response ID"], ["other-response"]] },
      } as never;
    });
    mockUpdateRange.mockImplementation(async () => {
      consumeSheetsApiTimeout();
      return { ok: true } as never;
    });
    mockBatchUpdate.mockImplementation(async () => {
      consumeSheetsApiTimeout();
      return { ok: true, data: { totalUpdatedRows: 1 } } as never;
    });
    mockAppendRows.mockImplementation(async () => {
      consumeSheetsApiTimeout();
      return {
        ok: true,
        data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
      } as never;
    });

    const result = await handleSheetsSync(makeJob());

    expect(result).toMatchObject({ ok: true, updatedRows: 1 });
    expect(mockReadRange).toHaveBeenCalledTimes(2);
    expect(mockUpdateRange).toHaveBeenCalledOnce();
    expect(mockBatchUpdate).toHaveBeenCalledOnce();
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(elapsedMs).toBe(SHEETS_API_TIMEOUT_MS * 5);
    expect(lockExpiresAtMs - elapsedMs).toBeGreaterThanOrEqual(
      SHEETS_API_TIMEOUT_MS,
    );
  });

  it("does not append the same response twice across repeated jobs", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValueOnce(null);
    mockGetIdempotencyKeyValue.mockResolvedValueOnce("done");

    const firstResult = await handleSheetsSync(makeJob());
    setupDbSelect([INTEGRATION], [RESPONSE], []);
    const secondResult = await handleSheetsSync(makeJob());

    expect(firstResult).toMatchObject({
      ok: true,
      provider: "google-sheets",
      updatedRows: 1,
    });
    expect(secondResult).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockSetIdempotencyKey).toHaveBeenCalledWith(
      "sheets-written:integration-1:response-1",
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
  });

  it("writes a header row when the sheet is empty", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [] },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({ rangeA1: "Sheet1!1:2" }),
    );
  });

  it("updates shared sheet title rows when only title headers changed", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    const sharedIdRow = [
      "Response ID",
      "Respondent UUID",
      "Submitted At",
      "Updated At",
      "Country Code",
      "Uniqueness Score",
      "Uniqueness Rating",
      "block-1",
    ];
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [sharedIdRow, ["回答ID"]],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [sharedIdRow, ["回答ID"]],
        },
      } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:2",
      values: [
        sharedIdRow,
        [
          "回答ID",
          "回答者UUID",
          "送信日時",
          "更新日時",
          "国コード",
          "ユニーク度スコア",
          "ユニーク度評価",
          "block-1",
        ],
      ],
    });
  });

  it("upgrades legacy 6-column shared sheets with Uniqueness Rating column during incremental sync", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    const legacy6ColumnIdRow = [
      "Response ID",
      "Respondent UUID",
      "Submitted At",
      "Updated At",
      "Country Code",
      "Uniqueness Score",
      "block-1",
    ];
    const legacy6ColumnTitleRow = [
      "回答ID",
      "回答者UUID",
      "送信日時",
      "更新日時",
      "国コード",
      "ユニーク度スコア",
      "block-1",
    ];
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [legacy6ColumnIdRow, legacy6ColumnTitleRow],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [legacy6ColumnIdRow, legacy6ColumnTitleRow],
        },
      } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:2",
      values: [
        [
          "Response ID",
          "Respondent UUID",
          "Submitted At",
          "Updated At",
          "Country Code",
          "Uniqueness Score",
          "block-1",
          "Uniqueness Rating",
        ],
        [
          "回答ID",
          "回答者UUID",
          "送信日時",
          "更新日時",
          "国コード",
          "ユニーク度スコア",
          "block-1",
          "ユニーク度評価",
        ],
      ],
    });
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-1", "", "", "", "", "1.0000", "hello", "高"]],
      }),
    );
  });

  it("does not treat a legacy first data row value as a shared title row", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [
            ["Response ID", "block-1"],
            ["回答ID", "legacy answer"],
          ],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["回答ID"]],
        },
      } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:1",
      values: [["Response ID", "block-1", "ユニーク度スコア"]],
    });
    expect(mockUpdateRange).not.toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({ rangeA1: "Sheet1!1:2" }),
    );
  });

  it("does not treat legacy data rows as shared title rows when headers match shared ids", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    const sharedIdRow = [
      "Response ID",
      "Respondent UUID",
      "Submitted At",
      "Updated At",
      "Country Code",
      "Uniqueness Score",
      "block-1",
    ];
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [
            sharedIdRow,
            [
              "response-1",
              "respondent-1",
              "2026-05-17T01:00:00.000Z",
              "",
              "JP",
              "1.0000",
              "legacy answer",
            ],
          ],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-1"]],
        },
      } as never);

    const result = await handleSheetsSync(makeJob());

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockUpdateRange).not.toHaveBeenCalled();
  });

  it("does not treat shared id headers without a title row as shared layout", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [
            [
              "Response ID",
              "Respondent UUID",
              "Submitted At",
              "Updated At",
              "Country Code",
              "Uniqueness Score",
              "block-1",
            ],
          ],
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          values: [["Response ID"], ["response-1"]],
        },
      } as never);

    const result = await handleSheetsSync(makeJob());

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockUpdateRange).not.toHaveBeenCalled();
  });

  it("uses the shared export sheet contract for empty-sheet headers, metadata, and raw Sheets writes", async () => {
    const responseDataJson = JSON.stringify([
      {
        question_id: "formula-block",
        question_type: "short_text",
        question_title: "=Formula",
        value: " =cmd",
      },
    ]);
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          id: "=response-1",
          responseDataJson,
          respondentUuid: "-respondent-1",
          submittedAt: new Date("2026-05-17T01:00:00.000Z"),
          updatedAt: new Date("2026-05-17T02:30:00.000Z"),
          countryCode: "JP",
          userAgent: " @ua",
        },
      ],
      [{ plateContent: JSON.stringify([{ type: "p" }]) }],
      [{ id: "=response-1" }],
      [
        {
          responseId: "=response-1",
          componentName: "canvas",
          componentValueHash: "same-hash",
          fingerprintType: "browser",
        },
      ],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({
      "formula-block": " =cmd",
    } as never);
    mockExtractQuestionsFromPlateContent.mockReturnValue([
      {
        blockId: "formula-block",
        title: "=Formula",
        type: "short_text",
        validation: {},
      },
    ]);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A3", updatedRows: 1 },
    } as never);

    await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        responseId: "=response-1",
      }),
    );

    expect(mockUpdateRange).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:2",
      values: [
        [
          "Response ID",
          "Respondent UUID",
          "Submitted At",
          "Updated At",
          "Country Code",
          "Uniqueness Score",
          "Uniqueness Rating",
          "formula-block",
        ],
        [
          "回答ID",
          "回答者UUID",
          "送信日時",
          "更新日時",
          "国コード",
          "ユニーク度スコア",
          "ユニーク度評価",
          "=Formula",
        ],
      ],
    });
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [
          [
            "=response-1",
            "-respondent-1",
            "2026-05-17T01:00:00.000Z",
            "2026-05-17T02:30:00.000Z",
            "JP",
            "1.0000",
            "高",
            " =cmd",
          ],
        ],
      }),
    );
    expect(mockUpdateRange.mock.calls[0]?.[1].values[0]).not.toContain(
      "UA UUID",
    );
    expect(mockUpdateRange.mock.calls[0]?.[1].values[0]).not.toContain(
      "canvas UUID",
    );
  });

  it("writes selected arbitrary validation output values with shared sheet headers", async () => {
    const structureJson = JSON.stringify({
      version: 1,
      settings: {
        validation_output_export: {
          values: [
            {
              rule_id: "rule-gh",
              provider_name: "github",
              rule_type: "user_exists",
              output_key: "followers",
              enabled: false,
            },
          ],
        },
      },
    });
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: "[]",
          respondentUuid: "respondent-1",
          submittedAt: new Date("2026-05-17T01:00:00.000Z"),
          updatedAt: null,
          countryCode: "JP",
          userAgent: null,
        },
      ],
      [{ plateContent: "[]" }],
      [{ id: "response-1" }],
      [],
      [{ structureJson }],
      [
        {
          responseId: "response-1",
          ruleId: "rule-gh",
          metadata: {
            validationOutputs: [
              {
                key: "username",
                label: "GitHub username",
                value: "octocat",
              },
              { key: "followers", label: "Followers", value: "42" },
              { key: "profile_score", label: "Profile score", value: "98.5" },
            ],
          },
          service: "github",
          ruleName: "GitHub rule",
          providerName: "github",
          ruleType: "user_exists",
        },
      ],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({} as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A3", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:2",
      values: [
        [
          "Response ID",
          "Respondent UUID",
          "Submitted At",
          "Updated At",
          "Country Code",
          "Uniqueness Score",
          "Uniqueness Rating",
          "validation_output:rule-gh:profile_score",
          "validation_output:rule-gh:username",
        ],
        [
          "回答ID",
          "回答者UUID",
          "送信日時",
          "更新日時",
          "国コード",
          "ユニーク度スコア",
          "ユニーク度評価",
          "Validation: GitHub rule (rule-gh) / Profile score [profile_score]",
          "Validation: GitHub rule (rule-gh) / GitHub username [username]",
        ],
      ],
    });
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [
          [
            "response-1",
            "respondent-1",
            "2026-05-17T01:00:00.000Z",
            "",
            "JP",
            "1.0000",
            "高",
            "98.5",
            "octocat",
          ],
        ],
      }),
    );
    expect(mockUpdateRange.mock.calls[0]?.[1].values.flat()).not.toContain(
      "Followers",
    );
  });

  it("writes selected validation output values to legacy sheet headers", async () => {
    const structureJson = JSON.stringify({
      version: 1,
      settings: {
        validation_output_export: {
          values: [
            {
              rule_id: "rule-gh",
              provider_name: "github",
              rule_type: "user_exists",
              output_key: "followers",
              enabled: false,
            },
          ],
        },
      },
    });
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          id: "response-1",
          responseDataJson: "[]",
          submittedAt: new Date("2026-05-17T01:00:00.000Z"),
        },
      ],
      [{ plateContent: "[]" }],
      [{ id: "response-1" }],
      [],
      [{ structureJson }],
      [
        {
          responseId: "response-1",
          ruleId: "rule-gh",
          metadata: {
            validationOutputs: [
              {
                key: "username",
                label: "GitHub username",
                value: "octocat",
              },
              { key: "followers", label: "Followers", value: "42" },
              { key: "profile_score", label: "Profile score", value: "98.5" },
            ],
          },
          service: "github",
          ruleName: "GitHub rule",
          providerName: "github",
          ruleType: "user_exists",
        },
      ],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: { values: [["Response ID"]] },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: { values: [["Response ID"]] },
      } as never);
    mockSafeParseResponseData.mockReturnValue({} as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).toHaveBeenCalledWith(TOKEN, {
      spreadsheetId: "spreadsheet-id",
      rangeA1: "Sheet1!1:1",
      values: [
        [
          "Response ID",
          "ユニーク度スコア",
          "Validation: GitHub rule (rule-gh) / Profile score [profile_score]",
          "Validation: GitHub rule (rule-gh) / GitHub username [username]",
        ],
      ],
    });
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-1", "1.0000", "98.5", "octocat"]],
      }),
    );
    expect(mockUpdateRange.mock.calls[0]?.[1].values.flat()).not.toContain(
      "Followers",
    );
  });

  it("uses display labels for dropdown, checkbox, and grid answers in shared sheet rows", async () => {
    const responseDataJson = JSON.stringify([
      {
        question_id: "tool-dropdown",
        question_type: "dropdown",
        question_title: "利用ツール",
        value: "react",
      },
      {
        question_id: "interest-checkbox",
        question_type: "checkbox",
        question_title: "興味",
        values: ["ts", "react"],
      },
      {
        question_id: "availability-choice-grid",
        question_type: "choice_grid",
        question_title: "参加可能日",
        responses: { monday: "morning" },
      },
      {
        question_id: "availability-checkbox-grid",
        question_type: "checkbox_grid",
        question_title: "参加可能時間",
        responses: { monday: ["morning", "evening"], tuesday: [] },
      },
    ]);
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          responseDataJson,
          respondentUuid: "respondent-choice",
          submittedAt: new Date("2026-05-17T01:00:00.000Z"),
          updatedAt: null,
          countryCode: "JP",
          userAgent: null,
        },
      ],
      [{ plateContent: JSON.stringify([{ type: "p" }]) }],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [] },
    } as never);
    mockSafeParseResponseData.mockImplementation((json) => {
      const parsed: unknown = JSON.parse(json);
      const result = responsePayloadItemSchema.array().safeParse(parsed);
      if (!result.success) return null;
      return Object.fromEntries(
        result.data.map((item) => {
          if (item.responses) {
            return [item.question_id, JSON.stringify(item.responses)];
          }
          if (Array.isArray(item.values)) {
            return [item.question_id, item.values.map(String).join(",")];
          }
          return [
            item.question_id,
            item.value === null || item.value === undefined
              ? ""
              : String(item.value),
          ];
        }),
      );
    });
    mockExtractQuestionsFromPlateContent.mockReturnValue([
      {
        blockId: "tool-dropdown",
        title: "利用ツール",
        type: "dropdown",
        validation: {
          options: [
            { id: "ts", label: "TypeScript" },
            { id: "react", label: "React" },
          ],
        },
      },
      {
        blockId: "interest-checkbox",
        title: "興味",
        type: "checkbox",
        validation: {
          options: [
            { id: "ts", label: "TypeScript" },
            { id: "react", label: "React" },
          ],
        },
      },
      {
        blockId: "availability-choice-grid",
        title: "参加可能日",
        type: "choice_grid",
        validation: {
          rows: [
            { id: "monday", label: "月曜" },
            { id: "tuesday", label: "火曜" },
          ],
          columns: [{ id: "morning", label: "午前" }],
        },
      },
      {
        blockId: "availability-checkbox-grid",
        title: "参加可能時間",
        type: "checkbox_grid",
        validation: {
          rows: [
            { id: "monday", label: "月曜" },
            { id: "tuesday", label: "火曜" },
            { id: "wednesday", label: "水曜" },
          ],
          columns: [
            { id: "morning", label: "午前" },
            { id: "evening", label: "夜" },
          ],
        },
      },
    ]);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A3", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    const updateValues = getFirstUpdateValues();
    expect(getUpdateRow(updateValues, 0)).toEqual([
      "Response ID",
      "Respondent UUID",
      "Submitted At",
      "Updated At",
      "Country Code",
      "Uniqueness Score",
      "Uniqueness Rating",
      "tool-dropdown",
      "interest-checkbox",
      "availability-choice-grid",
      "availability-checkbox-grid",
    ]);
    expect(getUpdateRow(updateValues, 1)).toEqual([
      "回答ID",
      "回答者UUID",
      "送信日時",
      "更新日時",
      "国コード",
      "ユニーク度スコア",
      "ユニーク度評価",
      "利用ツール",
      "興味",
      "参加可能日",
      "参加可能時間",
    ]);
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [
          [
            "response-1",
            "respondent-choice",
            "2026-05-17T01:00:00.000Z",
            "",
            "JP",
            "1.0000",
            "高",
            "React",
            "TypeScript, React",
            "月曜: 午前\n火曜: 未回答",
            "月曜: 午前, 夜\n火曜: 未回答\n水曜: 未回答",
          ],
        ],
      }),
    );
  });

  it("keeps unvisited section-branch answers blank and excludes section blocks in shared sheet rows", async () => {
    const responseDataJson = JSON.stringify([
      {
        question_id: "q-entity-type",
        question_type: "radio",
        question_title: "契約種別",
        value: "individual",
      },
    ]);
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          responseDataJson,
          respondentUuid: "respondent-individual",
          submittedAt: new Date("2026-05-17T01:00:00.000Z"),
        },
      ],
      [{ plateContent: JSON.stringify([{ type: "p" }]) }],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({
      "q-entity-type": "individual",
    } as never);
    mockExtractQuestionsFromPlateContent.mockReturnValue([
      {
        blockId: "q-entity-type",
        title: "契約種別",
        type: "radio",
        validation: {
          options: [{ id: "individual", label: "個人" }],
        },
      },
      {
        blockId: "section-corporate",
        title: "法人追加情報",
        type: "section_separator",
        validation: {},
      },
      {
        blockId: "q-company-name",
        title: "法人名",
        type: "short_text",
        validation: { required: true },
      },
    ]);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A3", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    const updateValues = getFirstUpdateValues();
    const idRow = getUpdateRow(updateValues, 0);
    const titleRow = getUpdateRow(updateValues, 1);
    expect(idRow).not.toContain("section-corporate");
    expect(titleRow).not.toContain("法人追加情報");
    expect(idRow.slice(-2)).toEqual(["q-entity-type", "q-company-name"]);
    expect(titleRow.slice(-2)).toEqual(["契約種別", "法人名"]);
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [
          [
            "response-1",
            "respondent-individual",
            "2026-05-17T01:00:00.000Z",
            "",
            "",
            "1.0000",
            "高",
            "個人",
            "",
          ],
        ],
      }),
    );
  });

  it("keeps duplicate shared sheet titles disambiguated with suffixes", async () => {
    setupDbSelect(
      [INTEGRATION],
      [
        {
          ...RESPONSE,
          responseDataJson: JSON.stringify([
            {
              question_id: "first-name",
              question_type: "short_text",
              question_title: "名前",
              value: "山田",
            },
            {
              question_id: "second-name",
              question_type: "short_text",
              question_title: "名前",
              value: "太郎",
            },
            {
              question_id: "literal-suffix-name",
              question_type: "short_text",
              question_title: "名前 (1)",
              value: "花子",
            },
          ]),
          respondentUuid: "respondent-duplicate",
          submittedAt: new Date("2026-05-17T01:00:00.000Z"),
        },
      ],
      [{ plateContent: JSON.stringify([{ type: "p" }]) }],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({
      "first-name": "山田",
      "literal-suffix-name": "花子",
      "second-name": "太郎",
    } as never);
    mockExtractQuestionsFromPlateContent.mockReturnValue([
      {
        blockId: "first-name",
        title: "名前",
        type: "short_text",
        validation: {},
      },
      {
        blockId: "second-name",
        title: "名前",
        type: "short_text",
        validation: {},
      },
      {
        blockId: "literal-suffix-name",
        title: "名前 (1)",
        type: "short_text",
        validation: {},
      },
    ]);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A3", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(getUpdateRow(getFirstUpdateValues(), 1).slice(-3)).toEqual([
      "名前",
      "名前 (2)",
      "名前 (1)",
    ]);
  });

  it("uses the submitted snapshot plate content when snapshotVersion is present", async () => {
    const snapshotPlateContent = JSON.stringify([{ type: "p" }]);
    setupDbSelect(
      [INTEGRATION],
      [RESPONSE],
      [{ plateContent: snapshotPlateContent }],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [["Response ID"]] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockExtractQuestionsFromPlateContent.mockReturnValue([
      {
        blockId: "block-1",
        title: "Submitted Label",
        type: "short_text",
        validation: {},
      },
    ]);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        responseId: "response-1",
        snapshotVersion: 3,
      }),
    );

    expect(mockExtractQuestionsFromPlateContent).toHaveBeenCalledWith(
      JSON.parse(snapshotPlateContent),
    );
    expect(mockUpdateRange).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        values: [["Response ID", "ユニーク度スコア", "Submitted Label"]],
      }),
    );
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [["response-1", "1.0000", "hello"]],
      }),
    );
  });

  it("skips header update when existing headers cover all columns", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    // Extra column already present — no new column needed
    mockReadRange.mockResolvedValue({
      ok: true,
      data: {
        values: [["Response ID", "ユニーク度スコア", "block-1", "extra-col"]],
      },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockUpdateRange).not.toHaveBeenCalled();
  });

  it("skips row write and returns invalid_data when response data is unparseable", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSafeParseResponseData.mockReturnValue(null);

    const result = await handleSheetsSync(makeJob());

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "invalid_data",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockSetIdempotencyKey).not.toHaveBeenCalled();
  });

  it("rethrows on rate limit from appendRows", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockAppendRows.mockResolvedValue({
      ok: false,
      error: { code: "rateLimit", message: "quota exceeded" },
    } as never);

    const job = makeJob();
    await expect(handleSheetsSync(job)).rejects.toThrow(
      "Google Sheets API rate limit",
    );
  });

  it("throws unauthorized response from updateRange as AUTH_REQUIRED", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [] },
    } as never);
    mockUpdateRange.mockResolvedValue({
      ok: false,
      error: { code: "unauthorized", message: "invalid credentials" },
    } as never);

    const job = makeJob();
    const task = handleSheetsSync(job);
    await expect(task).rejects.toThrow(UnrecoverableError);
    await expect(task).rejects.toThrow(
      "AUTH_REQUIRED: update headers: invalid credentials",
    );

    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it("throws unauthorized response from appendRows as AUTH_REQUIRED", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockAppendRows.mockResolvedValue({
      ok: false,
      error: { code: "unauthorized", message: "invalid credentials" },
    } as never);

    const job = makeJob();
    const task = handleSheetsSync(job);
    await expect(task).rejects.toThrow(UnrecoverableError);
    await expect(task).rejects.toThrow(
      "AUTH_REQUIRED: append rows: invalid credentials",
    );
  });

  it("throws forbidden response from appendRows as AUTH_REQUIRED", async () => {
    setupHappyPathMocks();
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockAppendRows.mockResolvedValue({
      ok: false,
      error: { code: "forbidden", message: "forbidden access" },
    } as never);

    const job = makeJob();
    const task = handleSheetsSync(job);
    await expect(task).rejects.toThrow(UnrecoverableError);
    await expect(task).rejects.toThrow(
      "AUTH_REQUIRED: append rows: forbidden access",
    );
  });
});

describe("handleSheetsSync — incremental piggyback batching (issue 688)", () => {
  const PIGGYBACK_RESPONSE = {
    id: "response-2",
    responseDataJson: '{"block-1":"world"}',
    formId: "form-1",
  };

  it("piggybacks another pending same-integration response into one appendRows call and marks both keys done", async () => {
    setupDbSelect(
      [INTEGRATION], // 0: integration
      [RESPONSE], // 1: target response
      [], // 2: form.plateContent
      [{ id: "response-1" }, { id: "response-2" }], // 3: uniqueness responseRows
      [], // 4: fingerprintDetail for uniqueness calc
      [], // 5: formStructure
      [], // 6: validationOutputsByResponseId (target)
      [{ id: "response-2" }], // 7: piggyback candidate IDs lookup
      [PIGGYBACK_RESPONSE], // 8: piggyback candidate details lookup
      [], // 9: fingerprintDetail scoped to piggyback candidates
      [], // 10: validationOutputsByResponseId (piggyback)
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2:A3", updatedRows: 2 },
    } as never);

    const result = await handleSheetsSync(makeJob());

    expect(result).toMatchObject({
      ok: true,
      provider: "google-sheets",
      updatedRange: "Sheet1!A2:A3",
      updatedRows: 2,
    });
    // No extra Sheets round trips for the piggybacked response: still exactly
    // one header+column read pair and one append.
    expect(mockReadRange).toHaveBeenCalledTimes(2);
    expect(mockAppendRows).toHaveBeenCalledOnce();
    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({
        rows: [
          ["response-1", "hello", "1.0000"],
          ["response-2", "hello", "1.0000"],
        ],
      }),
    );
    expect(mockSetIdempotencyKeys).toHaveBeenCalledWith(
      [
        "sheets-written:integration-1:response-1",
        "sheets-written:integration-1:response-2",
      ],
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
  });

  it("a piggybacked response's own later job skips without touching Sheets at all", async () => {
    setupHappyPathMocks();
    // Its idempotency key was already marked "done" by the leader job above.
    mockGetIdempotencyKeyValue.mockResolvedValue("done");

    const result = await handleSheetsSync(
      makeJob({
        formId: "form-1",
        integrationId: "integration-1",
        responseId: "response-2",
      }),
    );

    expect(result).toEqual({
      ok: true,
      skipped: 1,
      reason: "duplicate",
      provider: "google-sheets",
      jobId: "job-1",
      mode: "incremental",
      processed: 1,
      total: 1,
    });
    expect(mockReadRange).not.toHaveBeenCalled();
    expect(mockAppendRows).not.toHaveBeenCalled();
    expect(mockUpdateRange).not.toHaveBeenCalled();
  });

  it("excludes the target's own id and responses already written to the sheet from the piggyback batch", async () => {
    setupDbSelect(
      [INTEGRATION], // 0
      [RESPONSE], // 1: target = response-1
      [], // 2: form.plateContent
      [{ id: "response-1" }], // 3: uniqueness responseRows
      [], // 4: fingerprintDetail
      [], // 5: formStructure
      [], // 6: validationOutputsByResponseId (target)
      // 7: candidate IDs query defensively returns the target itself and an
      // already-written response too — both must be filtered out in code.
      [{ id: "response-1" }, { id: "response-3" }],
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange
      .mockResolvedValueOnce({
        ok: true,
        data: { values: [["Response ID", "block-1"]] },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: { values: [["Response ID"], ["response-3"]] },
      } as never);
    mockSafeParseResponseData.mockReturnValue({ "block-1": "hello" } as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({ rows: [["response-1", "hello", "1.0000"]] }),
    );
  });

  it("excludes an unparseable piggyback candidate from the batch and leaves its idempotency key untouched", async () => {
    setupDbSelect(
      [INTEGRATION], // 0
      [RESPONSE], // 1: target
      [], // 2: form.plateContent
      [{ id: "response-1" }, { id: "response-2" }], // 3: uniqueness responseRows
      [], // 4: fingerprintDetail
      [], // 5: formStructure
      [], // 6: validationOutputsByResponseId (target)
      [{ id: "response-2" }], // 7: piggyback candidate IDs lookup
      [PIGGYBACK_RESPONSE], // 8: piggyback candidate details lookup
    );
    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    // Target parses fine; the piggyback candidate does not.
    mockSafeParseResponseData.mockImplementation((_json, responseId) =>
      responseId === "response-1" ? { "block-1": "hello" } : null,
    );
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2", updatedRows: 1 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockAppendRows).toHaveBeenCalledWith(
      TOKEN,
      expect.objectContaining({ rows: [["response-1", "hello", "1.0000"]] }),
    );
    expect(mockSetIdempotencyKey).not.toHaveBeenCalledWith(
      "sheets-written:integration-1:response-2",
      DONE_IDEMPOTENCY_TTL_SECONDS,
      "done",
    );
  });

  it("does not exceed the batch limit cap when candidate count is large", async () => {
    const candidateCount = 200;
    const candidates = Array.from({ length: candidateCount }, (_, i) => ({
      ...RESPONSE,
      id: `candidate-${i}`,
      responseDataJson: "{}",
    }));
    const candidateIds = candidates.map((c) => ({ id: c.id }));

    setupDbSelect(
      [INTEGRATION], // 0: integration
      [RESPONSE], // 1: target response
      [], // 2: form.plateContent
      [{ id: RESPONSE.id }, ...candidateIds], // 3: uniqueness responseRows
      [], // 4: fingerprintDetail for uniqueness calc
      [], // 5: formStructure
      [], // 6: validationOutputsByResponseId (target)
      candidateIds, // 7: candidate IDs lookup (returns all 200 candidates)
      candidates.slice(0, 199), // 8: candidate details lookup (only first 199 due to cap = 199)
      [], // 9: fingerprintDetail scoped to piggyback candidates
      [], // 10: validationOutputsByResponseId (piggyback)
    );

    mockGetOAuthToken.mockResolvedValue(TOKEN as never);
    mockRefreshTokenIfNeeded.mockResolvedValue(TOKEN as never);
    mockWithRedisLock.mockImplementation(async (_key, fn) => fn());
    mockGetIdempotencyKeyValue.mockResolvedValue(null);
    mockSetIdempotencyKey.mockResolvedValue(undefined);
    mockReadRange.mockResolvedValue({
      ok: true,
      data: { values: [["Response ID", "block-1"]] },
    } as never);
    mockSafeParseResponseData.mockReturnValue({} as never);
    mockUpdateRange.mockResolvedValue({ ok: true } as never);
    mockAppendRows.mockResolvedValue({
      ok: true,
      data: { updatedRange: "Sheet1!A2:A201", updatedRows: 200 },
    } as never);

    await handleSheetsSync(makeJob());

    expect(mockAppendRows).toHaveBeenCalledOnce();
    const callArgs = mockAppendRows.mock.calls[0];
    if (!callArgs) throw new Error("appendRows not called");
    const appendedRows = callArgs[1].rows;
    expect(appendedRows.length).toBe(200); // 1 target + 199 candidates
  });
});
