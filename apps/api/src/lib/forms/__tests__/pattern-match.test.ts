import { describe, expect, it } from "vitest";

import { createPatternMatcher } from "../pattern-match";

const slowPattern = "^(a|a)*$";
const slowValue = `${"a".repeat(60)}!`;

describe("createPatternMatcher", () => {
  it("returns whether the value matches", () => {
    const match = createPatternMatcher();

    expect(match("aaa", "^a+$")).toBe(true);
    expect(match("abc", "^a+$")).toBe(false);
  });

  it("gives up on a pattern that backtracks exponentially", () => {
    const match = createPatternMatcher();

    expect(match(slowValue, slowPattern)).toBe("timeout");
    expect(match("aaa", "^a+$")).toBe(true);
  });

  it("stops matching once the shared budget is used up", () => {
    const match = createPatternMatcher(100);

    expect(match(slowValue, slowPattern)).toBe("timeout");
    expect(match("aaa", "^a+$")).toBe("timeout");
  });

  it("throws on an invalid pattern", () => {
    expect(() => createPatternMatcher()("a", "(")).toThrow();
  });
});
