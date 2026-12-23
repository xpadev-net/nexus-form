import { describe, expect, it } from "vitest";
import { buildScaleValues, MAX_SCALE_VALUES } from "../forms/form-block";

describe("buildScaleValues", () => {
  it("enumerates from min to max by step", () => {
    expect(buildScaleValues(0, 10, 5)).toEqual([0, 5, 10]);
    expect(buildScaleValues(1, 4, 2)).toEqual([1, 3]);
  });

  it.each([0, -1, Number.NaN])("treats step %d as 1", (step) => {
    expect(buildScaleValues(1, 3, step)).toEqual([1, 2, 3]);
  });

  it("returns nothing for an empty or non-finite range", () => {
    expect(buildScaleValues(5, 1, 1)).toEqual([]);
    expect(buildScaleValues(1, Number.POSITIVE_INFINITY, 1)).toEqual([]);
  });

  it("caps the number of values", () => {
    expect(buildScaleValues(0, 1e12, 1)).toHaveLength(MAX_SCALE_VALUES);
  });
});
