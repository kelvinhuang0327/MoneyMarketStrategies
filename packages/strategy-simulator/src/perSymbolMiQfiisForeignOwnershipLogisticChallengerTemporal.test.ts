import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import {
  canonicalStringify,
  CANONICAL_TRANSACTION_COST_BPS,
  parseTwStrategyResearchCsvText,
  parseTwseMiQfiisCsvText,
  RESEARCH_FEATURE_NAMES,
  SUPPORTED_TW_STRATEGY_TEMPORAL_CUTOFF_DATES,
  TWSE_MI_QFIIS_FEATURE_FIELDS,
  validateTwStrategyResearchRows,
} from "@mms/research-kernel";
import {
  runPerSymbolMiQfiisForeignOwnershipLogisticChallengerTemporal,
  type MiQfiisForeignOwnershipTemporalInput,
} from "./perSymbolMiQfiisForeignOwnershipLogisticChallengerTemporal.js";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function loadCanonicalInput(): MiQfiisForeignOwnershipTemporalInput {
  const ohlcvPath = path.resolve("data/market/p194-twstock-ohlcv-v1/p194_twstock_ohlcv_export.csv");
  const miQfiisPath = path.resolve("outputs/retraining/p198_0056_twse_mi_qfiis_foreign_ownership.csv");
  const ohlcvText = readFileSync(ohlcvPath, "utf8");
  const miQfiisText = readFileSync(miQfiisPath, "utf8");
  const parsedOhlcv = parseTwStrategyResearchCsvText(ohlcvText);
  const validatedOhlcv = validateTwStrategyResearchRows(parsedOhlcv, {
    dataEndDate: "2026-08-11",
    requiredSymbols: ["0056"],
  });
  return {
    rawRows: validatedOhlcv.rows,
    miQfiisRecords: parseTwseMiQfiisCsvText(miQfiisText),
    cutoffDates: SUPPORTED_TW_STRATEGY_TEMPORAL_CUTOFF_DATES,
    source: {
      ohlcvPath,
      ohlcvSha256: sha256(ohlcvText),
      miQfiisPath,
      miQfiisSha256: sha256(miQfiisText),
    },
    datasetVersion: {
      datasetId: "p198_0056_twse_mi_qfiis_foreign_ownership",
      version: "WORKTREE",
      source: "TWSE_MI_QFIIS_DAILY_FOREIGN_INVESTMENT",
    },
    reviewDate: "2026-08-20",
    candidateDataQualityBasis: "SOURCE_QUALIFIED_TWSE_MI_QFIIS_AND_OHLCV",
    roundTripCostBps: CANONICAL_TRANSACTION_COST_BPS,
    initialCapital: 1_000_000,
  };
}

// One canonical replay takes ~66s locally (measured 2026-12-10), so running
// it three times across this file pushed the determinism test (two replays)
// past its 120s timeout. Share the first canonical result between the two
// heavy tests; the determinism test still performs one fresh independent
// replay and compares it against the shared run, so its assertions are
// unchanged.
let canonicalResult:
  | ReturnType<typeof runPerSymbolMiQfiisForeignOwnershipLogisticChallengerTemporal>
  | undefined;

function runCanonicalOnce(): ReturnType<
  typeof runPerSymbolMiQfiisForeignOwnershipLogisticChallengerTemporal
> {
  canonicalResult ??= runPerSymbolMiQfiisForeignOwnershipLogisticChallengerTemporal(
    loadCanonicalInput(),
  );
  return canonicalResult;
}

describe("0056 MI_QFIIS foreign ownership temporal challenger", () => {
  it("evaluates the canonical four cutoffs with identical control/challenger populations", () => {
    const result = runCanonicalOnce();

    expect(result.symbol).toBe("0056");
    expect(result.classification).toBe("MMS_0056_MI_QFIIS_FOREIGN_OWNERSHIP_FEATURE_CHALLENGER_V1_READY_FOR_CTO_REVIEW");
    expect(result.requestedCutoffDates).toEqual([...SUPPORTED_TW_STRATEGY_TEMPORAL_CUTOFF_DATES]);
    expect(result.cutoffRuns).toHaveLength(4);
    expect(result.controlFeatureNames).toEqual([...RESEARCH_FEATURE_NAMES]);
    expect(result.featureNames).toEqual([...RESEARCH_FEATURE_NAMES, ...TWSE_MI_QFIIS_FEATURE_FIELDS]);
    expect(result.controlReproduction.status).toBe("PASS");
    expect(result.comparisonSummaryVsControl.directionalWins).toBe(3);
    expect(result.comparisonSummaryVsControl.calibrationWins).toBe(4);
    expect(result.comparisonSummaryVsControl.economicWins).toBe(3);
    expect(["KEEP_MI_QFIIS_FEATURE_SLICE", "REJECT_MI_QFIIS_FEATURE_SLICE", "NEED_ONE_CONFIRMATION"]).toContain(
      result.decision,
    );

    for (const cutoffRun of result.cutoffRuns) {
      expect(cutoffRun.asOf <= cutoffRun.cutoff).toBe(true);
      expect(cutoffRun.controlMetrics.trainingRows).toBe(cutoffRun.challengerMetrics.trainingRows);
      expect(cutoffRun.controlMetrics.validationRows).toBe(cutoffRun.challengerMetrics.validationRows);
      expect(cutoffRun.controlMetrics.finalTestRows).toBe(cutoffRun.challengerMetrics.finalTestRows);
      expect(cutoffRun.control.trainEndDate).toBe(cutoffRun.challenger.trainEndDate);
      expect(cutoffRun.control.validationStartDate).toBe(cutoffRun.challenger.validationStartDate);
      expect(cutoffRun.control.validationEndDate).toBe(cutoffRun.challenger.validationEndDate);
      expect(cutoffRun.control.finalTestStartDate).toBe(cutoffRun.challenger.finalTestStartDate);
      expect(cutoffRun.control.fit.fitPartition).toBe("TRAINING");
      expect(cutoffRun.challenger.fit.fitPartition).toBe("TRAINING");
      expect(cutoffRun.control.thresholdSelection.selectionPartition).toBe("VALIDATION");
      expect(cutoffRun.challenger.thresholdSelection.selectionPartition).toBe("VALIDATION");
      expect(cutoffRun.control.finalTest.evaluationPartition).toBe("FINAL_TEST");
      expect(cutoffRun.challenger.finalTest.evaluationPartition).toBe("FINAL_TEST");
      expect(cutoffRun.controlEconomic.transactionCostBps).toBe(10);
      expect(cutoffRun.challengerEconomic.transactionCostBps).toBe(10);
      expect(cutoffRun.controlEconomic.strategyPolicy).toBe("VALIDATION_THRESHOLD_LONG_CASH");
      expect(cutoffRun.challengerEconomic.strategyPolicy).toBe("VALIDATION_THRESHOLD_LONG_CASH");
      expect(cutoffRun.controlEconomic.benchmarkPolicy).toBe("ALWAYS_LONG_BENCHMARK");
      expect(cutoffRun.challengerEconomic.benchmarkPolicy).toBe("ALWAYS_LONG_BENCHMARK");
      expect(cutoffRun.miQfiisContext.strictPitRule).toBe("tradeDate < featureDate");
      expect(cutoffRun.miQfiisContext.missingContextRows).toBe(0);
      expect(cutoffRun.control.finalTestMetrics).toHaveProperty("accuracy");
      expect(cutoffRun.control.finalTestMetrics).toHaveProperty("balancedAccuracy");
      expect(cutoffRun.control.finalTestMetrics).toHaveProperty("logLoss");
      expect(cutoffRun.control.finalTestMetrics).toHaveProperty("brierScore");
      expect(cutoffRun.controlEconomic).toHaveProperty("strategyNetReturn");
      expect(cutoffRun.controlEconomic).toHaveProperty("benchmarkNetReturn");
      expect(cutoffRun.controlEconomic).toHaveProperty("excessReturn");
      expect(cutoffRun.controlEconomic).toHaveProperty("strategyMaximumDrawdown");
      expect(cutoffRun.controlEconomic).toHaveProperty("tradeCount");
      expect(cutoffRun.challenger.finalTestEconomicEvidence.rows.every((row) => row.targetDate <= cutoffRun.asOf))
        .toBe(true);
      expect(cutoffRun.normalizedResultSha256).toMatch(/^[a-f0-9]{64}$/);
    }
  }, 120_000);

  it("replays deterministically with fixed cost and no final-test tuning", () => {
    const first = runCanonicalOnce();
    const second = runPerSymbolMiQfiisForeignOwnershipLogisticChallengerTemporal({
      ...loadCanonicalInput(),
      targetSymbol: "0056",
    });

    expect(canonicalStringify(second)).toBe(canonicalStringify(first));
    expect(second.normalizedResultSha256).toBe(first.normalizedResultSha256);
    expect(second.roundTripCostBps).toBe(CANONICAL_TRANSACTION_COST_BPS);
    expect(second.promotionDecision).toBe("do_not_promote");
    expect(second.guardrails.supportsAutomaticPromotion).toBe(false);
    expect(second.featureNames).toHaveLength(8);
    // 180s: in a full-file run this test performs one fresh replay (~66s
    // locally), but run in isolation it also computes the shared first run
    // (~133s for two replays), and CI wall time inflates under parallel
    // test files. Scoped to this test only.
  }, 180_000);

  it("fails closed before fitting when the requested symbol and MI_QFIIS records are mixed", () => {
    const input = loadCanonicalInput();
    const firstRecord = input.miQfiisRecords[0];
    expect(firstRecord).toBeDefined();
    const mixedRecords = [
      Object.freeze({ ...firstRecord!, symbol: "0050" }),
      ...input.miQfiisRecords.slice(1),
    ];

    expect(() => runPerSymbolMiQfiisForeignOwnershipLogisticChallengerTemporal({
      ...input,
      targetSymbol: "0056",
      miQfiisRecords: mixedRecords,
    })).toThrow("STOP_MIXED_SYMBOL_INPUT");
  });
});
