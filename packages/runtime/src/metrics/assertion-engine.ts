import type { AssertionCheck, JsonValue, MetricResult } from '@attest/contracts';

import type { EvaluationDocument } from './evaluation-document.js';
import { evaluateLeafCheck } from './internal/checks.js';
import { needsJsonSchemaCompiler, type JsonSchemaCompiler } from './internal/json-schema-check.js';
import type { CheckEvaluation } from './internal/leaf-check.js';
import type { AssertionMetricDefinition } from './metric-definitions.js';

/** Retains the source check beside its verdict so callers can render precise assertion evidence. */
type AssertionCheckOutcome = CheckEvaluation & {
  check: AssertionCheck;
  children?: AssertionCheckOutcome[];
};

/** Lists each failed child by its one-based position so nested failures stay traceable. */
const aggregateFailureReasons = (
  combinator: 'all' | 'any',
  outcomes: AssertionCheckOutcome[],
): string => {
  const reasons = outcomes.flatMap((outcome, index) =>
    outcome.passed ? [] : [`${index + 1}: ${outcome.reason ?? 'failed'}`],
  );

  return `${combinator} failed (${reasons.join('; ')})`;
};

/** True when any check in the tree is a `json_schema` check that needs the Ajv compiler. */
const usesJsonSchemaCompiler = (checks: readonly AssertionCheck[]): boolean =>
  checks.some((check) => {
    if ('all' in check) return usesJsonSchemaCompiler(check.all);

    if ('any' in check) return usesJsonSchemaCompiler(check.any);

    if ('not' in check) return usesJsonSchemaCompiler([check.not]);

    return 'json_schema' in check && needsJsonSchemaCompiler(check.json_schema);
  });

/**
 * Purely composes spec checks: all requires every child, any requires one, and not inverts its
 * child. `jsonSchema` is required when `usesJsonSchemaCompiler` holds for the check.
 */
const evaluateAssertionCheck = (
  check: AssertionCheck,
  document: EvaluationDocument,
  jsonSchema?: JsonSchemaCompiler,
): AssertionCheckOutcome => {
  if ('all' in check) {
    const outcomes = check.all.map((child) => evaluateAssertionCheck(child, document, jsonSchema));
    const passed = outcomes.every((outcome) => outcome.passed);

    return passed
      ? { check, passed: true }
      : {
          check,
          passed: false,
          reason: aggregateFailureReasons('all', outcomes),
          children: outcomes,
        };
  }

  if ('any' in check) {
    const outcomes = check.any.map((child) => evaluateAssertionCheck(child, document, jsonSchema));
    const passed = outcomes.some((outcome) => outcome.passed);

    return passed
      ? { check, passed: true }
      : {
          check,
          passed: false,
          reason: aggregateFailureReasons('any', outcomes),
          children: outcomes,
        };
  }

  if ('not' in check) {
    const outcome = evaluateAssertionCheck(check.not, document, jsonSchema);

    return outcome.passed
      ? { check, passed: false, reason: 'not failed because its child passed' }
      : { check, passed: true };
  }

  return { check, ...evaluateLeafCheck(check, document, jsonSchema) };
};

type AssertionCheckDetails = {
  passed: boolean;
  reason?: string;
  comparison?: CheckEvaluation['comparison'];
  children?: JsonValue[];
};

/** Projects only assertion evidence, without copying the authored check definition. */
const checkDetails = (outcome: AssertionCheckOutcome): JsonValue => {
  const details: AssertionCheckDetails = { passed: outcome.passed };

  if (outcome.reason !== undefined) details.reason = outcome.reason;

  if (outcome.comparison !== undefined) details.comparison = outcome.comparison;

  if (outcome.children !== undefined) details.children = outcome.children.map(checkDetails);

  return details;
};

/** Scores the fraction of passing top-level checks; the metric passes only when every check passes. */
const evaluateAssertionMetric = (
  definition: AssertionMetricDefinition,
  document: EvaluationDocument,
  jsonSchema?: JsonSchemaCompiler,
): MetricResult => {
  const outcomes = definition.assert.map((check) =>
    evaluateAssertionCheck(check, document, jsonSchema),
  );

  const passedCount = outcomes.filter((outcome) => outcome.passed).length;

  const checks = outcomes.map(checkDetails);

  return {
    score: passedCount / outcomes.length,
    pass: passedCount === outcomes.length,
    details: { checks },
  };
};

export { evaluateAssertionCheck, evaluateAssertionMetric, usesJsonSchemaCompiler };
