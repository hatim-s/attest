import * as Schema from 'effect/Schema';
import { isString, isNumber, parseWithSchema } from '@attest/contracts';
import { isDeepStrictEqual } from 'node:util';

import type { LeafAssertionCheck } from '@attest/contracts';

import {
  resolveValuePath,
  type EvaluationDocument,
  type PathResolution,
} from '../evaluation-document.js';
import { evaluateJsonSchemaCheck, type JsonSchemaCompiler } from './json-schema-check.js';
import type { CheckEvaluation, LeafCheck } from './leaf-check.js';
import { pathNotFound } from './path.js';
import { evaluateSpansCheck } from './span-check.js';
import { evaluateToolCallsCheck } from './tool-calls-check.js';

// Catastrophic backtracking can block the event loop, so authored patterns only run on bounded input.
const MAXIMUM_REGEX_INPUT_BYTES = 65_536;

/** Finds what a check compares with, or the failed evaluation when `value_from` points at nothing. */
const resolveComparison = (
  check: LeafCheck<'equals'> | LeafCheck<'contains'>,
  document: EvaluationDocument,
): { value: unknown } | CheckEvaluation => {
  if (!('value_from' in check)) return { value: check.value };
  const resolution = resolveValuePath(document, check.value_from);

  return resolution.found
    ? { value: resolution.value }
    : { passed: false, reason: `case has no value at ${check.value_from}` };
};

const comparisonValuesSchema = Schema.Struct({ actual: Schema.Json, expected: Schema.Json });

/** Keeps comparison values separate until the persistence boundary has redacted them. */
const comparisonFailure = (
  operator: 'equals' | 'contains',
  path: string,
  actual: Extract<PathResolution, { found: true }>,
  expected: { value: unknown },
  reason: string,
): CheckEvaluation => {
  const values = parseWithSchema(comparisonValuesSchema, {
    actual: actual.value,
    expected: expected.value,
  });

  return values.ok
    ? { passed: false, reason, comparison: { operator, path, ...values.value } }
    : { passed: false, reason };
};

/** Evaluates structural JSON equality so object key order does not affect spec assertion results. */
const evaluateEqualsCheck = (
  check: LeafCheck<'equals'>,
  document: EvaluationDocument,
): CheckEvaluation => {
  const resolution = resolveValuePath(document, check.path);

  if (!resolution.found) {
    return pathNotFound(check.path);
  }

  const expected = resolveComparison(check, document);

  if ('passed' in expected) return expected;

  if (isDeepStrictEqual(resolution.value, expected.value)) {
    return { passed: true };
  }

  return comparisonFailure(
    'equals',
    check.path,
    resolution,
    expected,
    `value at ${check.path} did not equal the expected value`,
  );
};

/** Evaluates substring or array membership and rejects any other target type. */
const evaluateContainsCheck = (
  check: LeafCheck<'contains'>,
  document: EvaluationDocument,
): CheckEvaluation => {
  const resolution = resolveValuePath(document, check.path);

  if (!resolution.found) {
    return pathNotFound(check.path);
  }

  const expected = resolveComparison(check, document);

  if ('passed' in expected) return expected;

  if (isString(resolution.value)) {
    if (!isString(expected.value)) {
      return { passed: false, reason: `contains on string ${check.path} requires a string value` };
    }

    return resolution.value.includes(expected.value)
      ? { passed: true }
      : comparisonFailure(
          'contains',
          check.path,
          resolution,
          expected,
          `string at ${check.path} did not contain the expected substring`,
        );
  }

  if (Array.isArray(resolution.value)) {
    return resolution.value.some((value) => isDeepStrictEqual(value, expected.value))
      ? { passed: true }
      : comparisonFailure(
          'contains',
          check.path,
          resolution,
          expected,
          `array at ${check.path} did not contain the expected value`,
        );
  }

  return { passed: false, reason: `contains target at ${check.path} must be a string or array` };
};

/** Evaluates a JavaScript regex, refusing inputs past the byte cap before the pattern runs. */
const evaluateRegexCheck = (
  check: LeafCheck<'regex'>,
  document: EvaluationDocument,
): CheckEvaluation => {
  const resolution = resolveValuePath(document, check.path);

  if (!resolution.found) {
    return pathNotFound(check.path);
  }

  if (!isString(resolution.value)) {
    return { passed: false, reason: `regex target at ${check.path} must be a string` };
  }

  if (Buffer.byteLength(resolution.value) > MAXIMUM_REGEX_INPUT_BYTES) {
    return {
      passed: false,
      reason: `regex input at ${check.path} exceeds the ${MAXIMUM_REGEX_INPUT_BYTES}-byte limit`,
    };
  }

  if (new RegExp(check.pattern, check.flags).test(resolution.value)) {
    return { passed: true };
  }

  return { passed: false, reason: `string at ${check.path} did not match the regular expression` };
};

/** Requires a finite numeric target and applies every comparator present in the validated threshold. */
const evaluateThresholdCheck = (
  check: LeafCheck<'threshold'>,
  document: EvaluationDocument,
): CheckEvaluation => {
  const resolution = resolveValuePath(document, check.path);

  if (!resolution.found) {
    return pathNotFound(check.path);
  }

  if (!isNumber(resolution.value) || !Number.isFinite(resolution.value)) {
    return { passed: false, reason: `threshold target at ${check.path} must be a finite number` };
  }

  const value = resolution.value;

  const comparisonsHold =
    (check.lt === undefined || value < check.lt) &&
    (check.lte === undefined || value <= check.lte) &&
    (check.gt === undefined || value > check.gt) &&
    (check.gte === undefined || value >= check.gte);

  return comparisonsHold
    ? { passed: true }
    : {
        passed: false,
        reason: `value at ${check.path} did not satisfy every threshold comparator`,
      };
};

/** Tests path presence directly so null and false count as present values. */
const evaluateExistsCheck = (
  check: LeafCheck<'exists'>,
  document: EvaluationDocument,
): CheckEvaluation =>
  resolveValuePath(document, check.path).found ? { passed: true } : pathNotFound(check.path);

/**
 * Flatly dispatches validated leaf checks so expected assertion failures always remain data.
 * `jsonSchema` is the loaded Ajv compiler, needed only by `json_schema` checks with object schemas.
 */
const evaluateLeafCheck = (
  check: LeafAssertionCheck,
  document: EvaluationDocument,
  jsonSchema?: JsonSchemaCompiler,
): CheckEvaluation => {
  if ('equals' in check) {
    return evaluateEqualsCheck(check.equals, document);
  }

  if ('contains' in check) {
    return evaluateContainsCheck(check.contains, document);
  }

  if ('regex' in check) {
    return evaluateRegexCheck(check.regex, document);
  }

  if ('json_schema' in check) {
    return evaluateJsonSchemaCheck(
      check.json_schema,
      resolveValuePath(document, check.json_schema.path),
      jsonSchema,
    );
  }

  if ('threshold' in check) {
    return evaluateThresholdCheck(check.threshold, document);
  }

  if ('exists' in check) {
    return evaluateExistsCheck(check.exists, document);
  }

  if ('tool_calls' in check) {
    return evaluateToolCallsCheck(check.tool_calls, document.trace);
  }

  return evaluateSpansCheck(check.spans, document.trace);
};

export { evaluateLeafCheck };
