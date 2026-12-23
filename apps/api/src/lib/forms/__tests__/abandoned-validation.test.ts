import { MySqlDialect } from "drizzle-orm/mysql-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  selectWhere: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  getJobState: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@nexus-form/database", () => ({
  db: {
    select: () => ({
      from: () => ({ innerJoin: () => ({ where: mocks.selectWhere }) }),
    }),
    update: () => ({ set: mocks.updateSet }),
  },
}));
vi.mock("../../logger", () => ({ logWarn: mocks.logWarn }));
vi.mock("../../queues", () => ({
  getValidationQueue: () => ({ getJobState: mocks.getJobState }),
  isValidServiceName: () => true,
}));

import { releaseAbandonedPendingValidations } from "../abandoned-validation";

const row = { id: "result-1", service: "discord", jobId: "job-1" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectWhere.mockResolvedValue([row]);
  mocks.updateSet.mockReturnValue({ where: mocks.updateWhere });
  mocks.updateWhere.mockResolvedValue([{ affectedRows: 1 }]);
});

describe("releaseAbandonedPendingValidations", () => {
  it.each([
    "completed",
    "failed",
    "unknown",
  ])("expires the lease when the job is %s", async (state) => {
    mocks.getJobState.mockResolvedValue(state);

    await releaseAbandonedPendingValidations("form-1", {
      resultIds: ["result-1"],
    });

    expect(mocks.getJobState).toHaveBeenCalledExactlyOnceWith("job-1");
    const [update] = mocks.updateSet.mock.calls[0] ?? [];
    expect(update.nextRetryAt.getTime()).toBeLessThan(Date.now());
    const { sql, params } = new MySqlDialect().sqlToQuery(
      mocks.updateWhere.mock.calls[0]?.[0],
    );
    expect(sql).toMatch(/`jobId` = \? and .*`nextRetryAt` is null/);
    expect(params).toEqual(["result-1", "PENDING", "job-1"]);
  });

  it.each([
    "waiting",
    "active",
    "delayed",
    "prioritized",
    "waiting-children",
  ])("keeps the row while its job is %s", async (state) => {
    mocks.getJobState.mockResolvedValue(state);

    await releaseAbandonedPendingValidations("form-1", {
      responseIds: ["response-1"],
    });

    expect(mocks.updateSet).not.toHaveBeenCalled();
  });

  it("keeps the row and continues when the job state cannot be read", async () => {
    mocks.selectWhere.mockResolvedValue([row, { ...row, id: "result-2" }]);
    mocks.getJobState
      .mockRejectedValueOnce(new Error("Redis unavailable"))
      .mockResolvedValueOnce("failed");

    await releaseAbandonedPendingValidations("form-1", {
      responseIds: ["response-1"],
    });

    expect(mocks.logWarn).toHaveBeenCalledTimes(1);
    expect(mocks.updateSet).toHaveBeenCalledTimes(1);
  });

  it("only looks at leaseless PENDING rows of the requested form", async () => {
    mocks.selectWhere.mockResolvedValue([]);

    await releaseAbandonedPendingValidations("form-1", {
      resultIds: ["result-1"],
    });

    const { sql, params } = new MySqlDialect().sqlToQuery(
      mocks.selectWhere.mock.calls[0]?.[0],
    );
    expect(params).toEqual(["form-1", "result-1", "PENDING"]);
    expect(sql).toMatch(/`nextRetryAt` is null and .*`jobId` is not null/);
  });
});
