import { afterEach, describe, expect, it, vi } from "vitest";
import { generatePresignedUploadUrl } from "../client";

describe("generatePresignedUploadUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("signs the declared size and type so the storage enforces them", async () => {
    vi.stubEnv("S3_ENDPOINT", "http://127.0.0.1:9000");
    vi.stubEnv("S3_REGION", "us-east-1");
    vi.stubEnv("S3_ACCESS_KEY_ID", "test-access-key");
    vi.stubEnv("S3_SECRET_ACCESS_KEY", "test-secret-key");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "test-access-key");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-secret-key");

    const url = new URL(
      await generatePresignedUploadUrl(
        "tmp-bucket",
        "tmp/users/u1/image.png",
        60,
        "image/png",
        1234,
      ),
    );

    expect(url.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toEqual(
      expect.arrayContaining(["content-length", "content-type"]),
    );
  });
});
