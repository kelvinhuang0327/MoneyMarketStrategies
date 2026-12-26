/** White reality check on a panel of daily excess P&L, resampled with the stationary bootstrap. */

export interface ExcessPanel {
  /** Rows are days, columns are candidates, in whole minor units. */
  readonly values: Float64Array;
  readonly dayCount: number;
  readonly candidateCount: number;
}

export interface BootstrapSettings {
  readonly resamples: number;
  readonly expectedBlockLength: number;
  readonly random: () => number;
}

export interface RealityCheck {
  readonly statistic: number;
  /** (1 + resamples whose best recentred candidate reaches the statistic) / (resamples + 1) */
  readonly pValue: number;
  /** What the best of all candidates earns by luck alone. */
  readonly luckMedian: number;
  readonly luck95thPercentile: number;
  readonly selectedStandardDeviation: number;
}

/** sfc32: 128 bits of state, so separate streams do not overlap in practice. */
export function createRandom(seed: number, stream: number, purpose: number): () => number {
  let a = seed | 0;
  let b = stream | 0;
  let c = purpose | 0;
  let counter = 1;
  const next = (): number => {
    const sum = (((a + b) | 0) + counter) | 0;
    counter = (counter + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (((c << 21) | (c >>> 11)) + sum) | 0;
    return (sum >>> 0) / 4_294_967_296;
  };
  for (let index = 0; index < 20; index += 1) next();
  return next;
}

/** Depends on the number of days only, never on the P&L. */
export function expectedBlockLength(dayCount: number): number {
  return Math.max(1, Math.round(Math.cbrt(dayCount)));
}

export function candidateTotals({ values, dayCount, candidateCount }: ExcessPanel): Float64Array {
  const totals = new Float64Array(candidateCount);
  for (let day = 0; day < dayCount; day += 1) {
    for (let candidate = 0; candidate < candidateCount; candidate += 1) {
      totals[candidate]! += values[day * candidateCount + candidate]!;
    }
  }
  return totals;
}

/**
 * Per resample, the largest (resampled total - observed total) over all candidates, and that of one tracked
 * candidate. Totals are whole numbers, so sums are exact and do not depend on the order of addition.
 */
export function bootstrapMaxima(
  panel: ExcessPanel,
  { resamples, expectedBlockLength: blockLength, random }: BootstrapSettings,
  tracked: number,
): { readonly maxima: Float64Array; readonly tracked: Float64Array } {
  const { values, dayCount, candidateCount } = panel;
  if (dayCount < 1 || candidateCount < 1 || values.length !== dayCount * candidateCount) {
    throw new TypeError("excess panel must have one value per day and candidate");
  }
  if (!values.every(Number.isSafeInteger)) throw new TypeError("excess panel must hold whole minor units");
  // Running totals over two copies of the panel, so that a block may wrap past the last day.
  const running = new Float64Array((2 * dayCount + 1) * candidateCount);
  for (let index = 0; index < 2 * dayCount * candidateCount; index += 1) {
    running[index + candidateCount] = running[index]! + values[index % values.length]!;
  }
  const totals = running.slice(dayCount * candidateCount, (dayCount + 1) * candidateCount);
  const logContinue = Math.log(1 - 1 / blockLength);
  const maxima = new Float64Array(resamples);
  const trackedDeviations = new Float64Array(resamples);
  const sums = new Float64Array(candidateCount);
  for (let resample = 0; resample < resamples; resample += 1) {
    sums.fill(0);
    let remaining = dayCount;
    while (remaining > 0) {
      const start = Math.floor(random() * dayCount);
      const length = Math.min(remaining, 1 + Math.floor(Math.log(1 - random()) / logContinue));
      const from = start * candidateCount;
      const to = from + length * candidateCount;
      for (let candidate = 0; candidate < candidateCount; candidate += 1) {
        sums[candidate]! += running[to + candidate]! - running[from + candidate]!;
      }
      remaining -= length;
    }
    let maximum = -Infinity;
    for (let candidate = 0; candidate < candidateCount; candidate += 1) {
      maximum = Math.max(maximum, sums[candidate]! - totals[candidate]!);
    }
    maxima[resample] = maximum;
    trackedDeviations[resample] = sums[tracked]! - totals[tracked]!;
  }
  return { maxima, tracked: trackedDeviations };
}

export function pValueOf(maxima: Float64Array, statistic: number): number {
  let reached = 1;
  for (const maximum of maxima) if (maximum >= statistic) reached += 1;
  return reached / (maxima.length + 1);
}

export function runRealityCheck(panel: ExcessPanel, selected: number, settings: BootstrapSettings): RealityCheck {
  if (!Number.isInteger(selected) || selected < 0 || selected >= panel.candidateCount) {
    throw new TypeError("selected candidate is not in the panel");
  }
  const { maxima, tracked } = bootstrapMaxima(panel, settings, selected);
  const statistic = candidateTotals(panel)[selected]!;
  const sorted = maxima.slice().sort();
  const quantile = (share: number) => sorted[Math.min(sorted.length, Math.ceil(share * sorted.length)) - 1]!;
  const mean = tracked.reduce((sum, value) => sum + value, 0) / tracked.length;
  const variance = tracked.reduce((sum, value) => sum + (value - mean) ** 2, 0) / tracked.length;
  return Object.freeze({
    statistic,
    pValue: pValueOf(maxima, statistic),
    luckMedian: quantile(0.5),
    luck95thPercentile: quantile(0.95),
    selectedStandardDeviation: Math.sqrt(variance),
  });
}

const Z_80_PERCENT_POWER = 0.8416212;

/** Days until an advantage of this size would be told from zero with 80% power; null when there is none. */
export function requiredDays(dayCount: number, statistic: number, critical: number, standardDeviation: number): number | null {
  if (!(statistic > 0)) return null;
  return Math.ceil(dayCount * ((critical + Z_80_PERCENT_POWER * standardDeviation) / statistic) ** 2);
}
