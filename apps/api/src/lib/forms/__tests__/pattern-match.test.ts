import { describe, expect, it } from "vitest";

import { matchPatternWithTimeout } from "../pattern-match";

describe("matchPatternWithTimeout", () => {
  it("returns whether the value matches", () => {
    expect(matchPatternWithTimeout("aaa", "^a+$")).toBe(true);
    expect(matchPatternWithTimeout("abc", "^a+$")).toBe(false);
  });

  it("gives up on a pattern that backtracks exponentially", () => {
    const value = `${"a".repeat(60)}!`;

    expect(matchPatternWithTimeout(value, "^(a|a)*$")).toBe("timeout");
    expect(matchPatternWithTimeout("aaa", "^a+$")).toBe(true);
  });

  it("throws on an invalid pattern", () => {
    expect(() => matchPatternWithTimeout("a", "(")).toThrow();
  });
});
