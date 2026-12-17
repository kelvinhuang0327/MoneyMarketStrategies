import { hashValue } from "./evidence.js";
import { standardize } from "./scaler.js";
import {
  fail,
  type LogisticRegressionConfig,
  type LogisticRegressionFit,
  type PartitionKind,
  type RowPartition,
  type StandardScalerFit,
  type TrainingClassWeightComputation,
  type TrainingClassWeights,
} from "./types.js";

export const DEFAULT_LOGISTIC_REGRESSION_CONFIG: LogisticRegressionConfig = Object.freeze({
  iterations: 2500,
  learningRate: 0.08,
  l2: 0.01,
});

export function normalizeLogisticRegressionConfig(
  partial: Partial<LogisticRegressionConfig> = {},
): LogisticRegressionConfig {
  const config = {
    iterations: partial.iterations ?? DEFAULT_LOGISTIC_REGRESSION_CONFIG.iterations,
    learningRate: partial.learningRate ?? DEFAULT_LOGISTIC_REGRESSION_CONFIG.learningRate,
    l2: partial.l2 ?? DEFAULT_LOGISTIC_REGRESSION_CONFIG.l2,
  };
  if (!Number.isInteger(config.iterations) || config.iterations <= 0) {
    fail(`logistic iterations must be a positive integer: ${config.iterations}`);
  }
  if (!Number.isFinite(config.learningRate) || config.learningRate <= 0) {
    fail(`logistic learning rate must be finite and positive: ${config.learningRate}`);
  }
  if (!Number.isFinite(config.l2) || config.l2 < 0) {
    fail(`logistic L2 must be finite and non-negative: ${config.l2}`);
  }
  return Object.freeze(config);
}

export function sigmoid(value: number): number {
  if (value >= 0) {
    const exponent = Math.exp(-value);
    return 1 / (1 + exponent);
  }
  const exponent = Math.exp(value);
  return exponent / (1 + exponent);
}

function dot(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) fail("dot-product vectors differ in length");
  // Same left-to-right summation order as a reduce from 0, so results are bit-identical.
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) {
    const rightValue = right[index];
    if (rightValue === undefined) fail("dot-product vector is incomplete");
    sum += (left[index] as number) * rightValue;
  }
  return sum;
}

/** Bias-prefixed standardized inputs, one per row; computed once per fit instead of per iteration. */
function standardizedInputs(
  partition: RowPartition<"TRAINING">,
  scaler: StandardScalerFit,
): readonly (readonly number[])[] {
  return partition.rows.map((row) => [1, ...standardize(row.features, scaler)]);
}

export interface FitLogisticRegressionOptions {
  readonly classWeights?: TrainingClassWeights;
}

export function computeTrainingClassWeights(
  untrustedPartition: RowPartition<PartitionKind>,
): TrainingClassWeightComputation {
  if (untrustedPartition.kind !== "TRAINING") {
    fail(`class weights require TRAINING rows, received ${untrustedPartition.kind}`);
  }
  const partition = untrustedPartition as RowPartition<"TRAINING">;
  const trainingRowCount = partition.rows.length;
  if (trainingRowCount === 0) fail("cannot compute class weights on zero training rows");
  const trainingUpRows = partition.rows.filter((row) => row.target === 1).length;
  const trainingDownRows = trainingRowCount - trainingUpRows;
  if (trainingUpRows === 0 || trainingDownRows === 0) {
    return Object.freeze({
      status: "unavailable" as const,
      reason: `training partition contains only one class (up=${trainingUpRows}, down=${trainingDownRows})`,
      sourcePartition: "TRAINING",
      trainingRowCount,
      trainingUpRows,
      trainingDownRows,
    });
  }
  return Object.freeze({
    status: "available" as const,
    weights: Object.freeze({
      sourcePartition: "TRAINING",
      trainingRowCount,
      trainingUpRows,
      trainingDownRows,
      weightUp: trainingRowCount / (2 * trainingUpRows),
      weightDown: trainingRowCount / (2 * trainingDownRows),
    }),
  });
}

function assertClassWeightsMatchPartition(
  partition: RowPartition<"TRAINING">,
  classWeights: TrainingClassWeights,
): void {
  if (classWeights.sourcePartition !== "TRAINING") {
    fail("class weights must be derived from the TRAINING partition");
  }
  const computed = computeTrainingClassWeights(partition);
  if (computed.status === "unavailable") {
    fail(`class weights are unavailable: ${computed.reason}`);
  }
  if (
    classWeights.trainingRowCount !== computed.weights.trainingRowCount
    || classWeights.trainingUpRows !== computed.weights.trainingUpRows
    || classWeights.trainingDownRows !== computed.weights.trainingDownRows
    || classWeights.weightUp !== computed.weights.weightUp
    || classWeights.weightDown !== computed.weights.weightDown
  ) {
    fail("supplied class weights do not match TRAINING labels");
  }
}

function observationClassWeight(
  target: 0 | 1,
  classWeights: TrainingClassWeights | undefined,
): number {
  if (classWeights === undefined) return 1;
  return target === 1 ? classWeights.weightUp : classWeights.weightDown;
}

function regularizedLoss(
  partition: RowPartition<"TRAINING">,
  inputs: readonly (readonly number[])[],
  weights: readonly number[],
  config: LogisticRegressionConfig,
  classWeights: TrainingClassWeights | undefined,
): number {
  const epsilon = 1e-12;
  const dataLoss = partition.rows.reduce((sum, row, rowIndex) => {
    const rowInputs = inputs[rowIndex];
    if (rowInputs === undefined) fail("model input vector is missing");
    const probability = sigmoid(dot(weights, rowInputs));
    const observationLoss = -(
      row.target * Math.log(probability + epsilon)
      + (1 - row.target) * Math.log(1 - probability + epsilon)
    );
    return sum + observationClassWeight(row.target, classWeights) * observationLoss;
  }, 0) / partition.rows.length;
  const penalty = weights.slice(1).reduce((sum, weight) => sum + weight ** 2, 0);
  return dataLoss + (config.l2 / 2) * penalty;
}

export function fitLogisticRegression(
  untrustedPartition: RowPartition<PartitionKind>,
  scaler: StandardScalerFit,
  partialConfig: Partial<LogisticRegressionConfig> = {},
  options: FitLogisticRegressionOptions = {},
): LogisticRegressionFit {
  if (untrustedPartition.kind !== "TRAINING") {
    fail(`model fit requires TRAINING rows, received ${untrustedPartition.kind}`);
  }
  const partition = untrustedPartition as RowPartition<"TRAINING">;
  if (partition.rows.length === 0) fail("cannot fit model on zero training rows");
  if (
    scaler.fitPartition !== "TRAINING"
    || scaler.fitRowCount !== partition.rows.length
    || scaler.fitRowIdentitySha256 !== partition.rowIdentitySha256
  ) {
    fail("model rows do not match the training-only scaler fit");
  }
  const config = normalizeLogisticRegressionConfig(partialConfig);
  const classWeights = options.classWeights;
  if (classWeights !== undefined) {
    assertClassWeightsMatchPartition(partition, classWeights);
  }
  const featureCount = partition.rows[0]?.features.length;
  if (featureCount === undefined || featureCount === 0) {
    fail("training feature vector must not be empty");
  }
  if (partition.rows.some((row) => row.features.length !== featureCount)) {
    fail("training feature vectors differ in length");
  }
  const weights = Array.from({ length: featureCount + 1 }, () => 0);
  const rowInputs = standardizedInputs(partition, scaler);
  const initialRegularizedLoss = regularizedLoss(
    partition,
    rowInputs,
    weights,
    config,
    classWeights,
  );
  // Hot loop (M7 profile: fit + dot + sigmoid were ~63% of a temporal
  // replay). Flatten inputs/targets/observation weights once and inline
  // dot/sigmoid, reusing one gradient buffer. Every summation keeps its
  // original order (dot left-to-right from 0, gradient accumulated row
  // by row, index by index), so fitted weights are bit-identical.
  const width = featureCount + 1;
  const flatInputs = new Float64Array(partition.rows.length * width);
  const targets = new Float64Array(partition.rows.length);
  const observationWeights = new Float64Array(partition.rows.length);
  for (let rowIndex = 0; rowIndex < partition.rows.length; rowIndex += 1) {
    const row = partition.rows[rowIndex];
    const inputs = rowInputs[rowIndex];
    if (row === undefined || inputs === undefined) fail("model input vector is missing");
    for (let index = 0; index < width; index += 1) {
      const input = inputs[index];
      if (input === undefined) fail("model input vector is incomplete");
      flatInputs[rowIndex * width + index] = input;
    }
    targets[rowIndex] = row.target;
    observationWeights[rowIndex] = observationClassWeight(row.target, classWeights);
  }
  const flatWeights = new Float64Array(width);
  const gradient = new Float64Array(width);
  for (let iteration = 0; iteration < config.iterations; iteration += 1) {
    gradient.fill(0);
    for (let rowIndex = 0; rowIndex < partition.rows.length; rowIndex += 1) {
      const offset = rowIndex * width;
      let sum = 0;
      for (let index = 0; index < width; index += 1) {
        sum += (flatWeights[index] as number) * (flatInputs[offset + index] as number);
      }
      const probability = sum >= 0
        ? 1 / (1 + Math.exp(-sum))
        : Math.exp(sum) / (1 + Math.exp(sum));
      const weightedError = (observationWeights[rowIndex] as number)
        * (probability - (targets[rowIndex] as number));
      for (let index = 0; index < width; index += 1) {
        gradient[index] = (gradient[index] as number)
          + weightedError * (flatInputs[offset + index] as number);
      }
    }
    for (let index = 0; index < width; index += 1) {
      const weight = flatWeights[index] as number;
      const regularization = index === 0 ? 0 : config.l2 * weight;
      flatWeights[index] = weight - config.learningRate
        * ((gradient[index] as number) / partition.rows.length + regularization);
    }
  }
  for (let index = 0; index < width; index += 1) {
    weights[index] = flatWeights[index] as number;
  }
  const typedWeights = Object.freeze([...weights]);
  const finalRegularizedLoss = regularizedLoss(
    partition,
    rowInputs,
    typedWeights,
    config,
    classWeights,
  );
  if (!(finalRegularizedLoss < initialRegularizedLoss)) {
    fail("training did not reduce regularized loss");
  }
  const state = classWeights === undefined
    ? {
      weights: typedWeights,
      fitRowIdentitySha256: partition.rowIdentitySha256,
      config,
    }
    : {
      weights: typedWeights,
      fitRowIdentitySha256: partition.rowIdentitySha256,
      config,
      classWeights,
    };
  return Object.freeze({
    fitPartition: "TRAINING",
    weights: typedWeights,
    fitRowCount: partition.rows.length,
    fitRowIdentitySha256: partition.rowIdentitySha256,
    initialRegularizedLoss,
    finalRegularizedLoss,
    config,
    ...(classWeights === undefined ? {} : { classWeights }),
    stateSha256: hashValue(state),
  });
}

export function predictProbability(
  features: readonly number[],
  scaler: StandardScalerFit,
  model: LogisticRegressionFit,
): number {
  return sigmoid(dot(model.weights, [1, ...standardize(features, scaler)]));
}
