import { describe, expect, it } from "vitest";
import {
  bootstrapMaxima,
  candidateTotals,
  createRandom,
  expectedBlockLength,
  pValueOf,
  requiredDays,
  runRealityCheck,
  type ExcessPanel,
} from "./realityCheck.js";

const DAYS = 300;

function panel(candidateCount: number, value: (day: number, candidate: number) => number, dayCount = DAYS): ExcessPanel {
  return {
    dayCount,
    candidateCount,
    values: Float64Array.from({ length: dayCount * candidateCount }, (_, index) => (
      value(Math.floor(index / candidateCount), index % candidateCount)
    )),
  };
}

const settings = (dayCount = DAYS, resamples = 1_999) => ({
  resamples, expectedBlockLength: expectedBlockLength(dayCount), random: createRandom(7, 0, 2),
});

/** Whole-number noise with a fixed seed, independent of the generator stream the bootstrap uses. */
function noise(seed: number): (day: number) => number {
  const random = createRandom(seed, 0, 1);
  const values = Array.from({ length: 2_000 }, () => Math.round((random() + random() + random() + random() - 2) * 10_000));
  return (day) => values[day]!;
}

describe("reality check", () => {
  const steady = noise(1);
  it.each([
    { name: "every day is 0", value: () => 0, pValue: 1 },
    { name: "a single extreme day carries the whole profit", value: (day: number) => (day === 50 ? 5_000_000 : 0), minimum: 0.2 },
    { name: "noise around 0", value: steady, minimum: 0.05 },
    { name: "a steady advantage many times the noise", value: (day: number) => steady(day) + 5_000, maximum: 0.001 },
    { name: "a steady loss", value: (day: number) => steady(day) - 5_000, minimum: 0.99 },
  ])("one candidate: $name", ({ value, pValue, minimum, maximum }) => {
    const { pValue: actual } = runRealityCheck(panel(1, value), 0, settings());
    if (pValue !== undefined) expect(actual).toBe(pValue);
    if (minimum !== undefined) expect(actual).toBeGreaterThan(minimum);
    if (maximum !== undefined) expect(actual).toBeLessThanOrEqual(maximum);
  });

  it("gives 12 identical candidates exactly the result of one", () => {
    const value = (day: number) => steady(day) + 300;
    expect(runRealityCheck(panel(12, value), 5, settings())).toEqual(runRealityCheck(panel(1, value), 0, settings()));
  });

  it("asks more of the best of 12 unrelated candidates than of one", () => {
    const columns = Array.from({ length: 12 }, (_, index) => noise(index + 1));
    const many = panel(12, (day, candidate) => columns[candidate]!(day) + (candidate === 0 ? 600 : 0));
    const alone = panel(1, (day) => columns[0]!(day) + 600);
    const [best, single] = [runRealityCheck(many, 0, settings()), runRealityCheck(alone, 0, settings())];
    expect(best.statistic).toBe(single.statistic);
    expect(best.pValue).toBeGreaterThan(single.pValue);
    expect(best.luck95thPercentile).toBeGreaterThan(single.luck95thPercentile);
    expect(best.luckMedian).toBeGreaterThan(0);
  });

  it("matches a day-by-day resampling written out in full", () => {
    const small = panel(3, (day, candidate) => ((day * 7 + candidate * 3) % 11) - 5, 13);
    const actual = bootstrapMaxima(small, { resamples: 50, expectedBlockLength: 4, random: createRandom(3, 1, 2) }, 1);
    const random = createRandom(3, 1, 2);
    const totals = candidateTotals(small);
    for (let resample = 0; resample < 50; resample += 1) {
      const days: number[] = [];
      while (days.length < 13) {
        const start = Math.floor(random() * 13);
        const length = 1 + Math.floor(Math.log(1 - random()) / Math.log(1 - 1 / 4));
        for (let step = 0; step < length && days.length < 13; step += 1) days.push((start + step) % 13);
      }
      const deviations = [0, 1, 2].map((candidate) => (
        days.reduce((sum, day) => sum + small.values[day * 3 + candidate]!, 0) - totals[candidate]!
      ));
      expect(actual.maxima[resample]).toBe(Math.max(...deviations));
      expect(actual.tracked[resample]).toBe(deviations[1]);
    }
  });

  it("keeps the average block length and uses single days at length 1", () => {
    const runs = panel(1, (day) => (day < 150 ? 1 : -1));
    const spread = (length: number) => {
      const { tracked } = bootstrapMaxima(runs, { resamples: 2_000, expectedBlockLength: length, random: createRandom(1, 0, 2) }, 0);
      return Math.sqrt(tracked.reduce((sum, value) => sum + value ** 2, 0) / tracked.length);
    };
    // Independent days give sqrt(300) = 17.3; long blocks keep the two runs together.
    expect(spread(1)).toBeGreaterThan(16);
    expect(spread(1)).toBeLessThan(18.6);
    expect(spread(30)).toBeGreaterThan(3 * spread(1));
  });

  it.each([[1, 1], [2, 1], [27, 3], [250, 6], [1_203, 11]])("uses the cube root of %i days as the block length", (days, expected) => {
    expect(expectedBlockLength(days)).toBe(expected);
  });

  it("counts ties against the candidate and never reports p = 0", () => {
    expect(pValueOf(Float64Array.of(1, 2, 3, 4), 3)).toBe(3 / 5);
    expect(pValueOf(Float64Array.of(1, 2, 3, 4), 9)).toBe(1 / 5);
  });

  it("reports how many days it would take, or null without an advantage", () => {
    expect(requiredDays(1_000, 100, 200, 100)).toBe(8_075);
    expect(requiredDays(1_000, 0, 200, 100)).toBeNull();
    expect(requiredDays(1_000, -1, 200, 100)).toBeNull();
  });

  it("rejects a panel it cannot sum exactly, and a candidate outside it", () => {
    expect(() => runRealityCheck(panel(1, () => 0.5), 0, settings())).toThrow(/whole minor units/);
    expect(() => runRealityCheck({ ...panel(2, () => 0), dayCount: 1 }, 0, settings())).toThrow(/one value per day/);
    expect(() => runRealityCheck(panel(2, () => 0), 2, settings())).toThrow(/not in the panel/);
  });
});
