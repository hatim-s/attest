import { foreignMessage, isBoolean } from '@attest/contracts';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import * as Effect from 'effect/Effect';

import type { PathResolution } from '../evaluation-document.js';
import { AttestMetricError } from '../errors.js';
import type { CheckEvaluation, LeafCheck } from './leaf-check.js';
import { pathNotFound } from './path.js';

type JsonSchemaCheck = LeafCheck<'json_schema'>;

type ObjectJsonSchema = Exclude<JsonSchemaCheck['schema'], boolean>;

type SchemaValidator = {
  validate: ValidateFunction;
  formatErrors: (errors: ValidateFunction['errors']) => string;
};

// Config validation freezes metric definitions before evaluation, so object identity is a safe cache key.
const schemaValidators = new WeakMap<object, SchemaValidator>();

/** Imports Ajv's Draft 2020-12 build; Node and Bun both expose its class as a named export. */
const importAjv = () => import('ajv/dist/2020.js');

/** Compiles one object schema into a validator; built from the lazily loaded Ajv module. */
type JsonSchemaCompiler = (schema: ObjectJsonSchema) => SchemaValidator;

/**
 * Builds the compiler from the Ajv module. Each schema compiles in an isolated Ajv registry so
 * independent `$id` values cannot collide.
 */
const createJsonSchemaCompiler =
  (ajvModule: Awaited<ReturnType<typeof importAjv>>): JsonSchemaCompiler =>
  (schema) => {
    const ajv = new ajvModule.Ajv2020({ allErrors: true, strict: false });

    try {
      const validate = ajv.compile(schema);

      return {
        validate,
        formatErrors: (errors) => ajv.errorsText(errors, { separator: '; ' }),
      };
    } catch (error) {
      const message = foreignMessage(error, String(error));
      throw new AttestMetricError(
        'invalid_json_schema',
        `JSON Schema could not be compiled: ${message}`,
        {
          cause: error,
        },
      );
    }
  };

/**
 * Builds the compiler from an Ajv import. A failed import keeps the `invalid_json_schema` code,
 * the only code for this check, so the metric ends with a typed error and the case continues;
 * the message says the install is broken, not the schema.
 */
const loadJsonSchemaCompilerFrom = (
  importModule: typeof importAjv,
): Effect.Effect<JsonSchemaCompiler, AttestMetricError> =>
  Effect.map(
    Effect.tryPromise({
      try: importModule,
      catch: (cause) =>
        new AttestMetricError(
          'invalid_json_schema',
          `Could not load the JSON Schema validator (ajv): ${foreignMessage(cause, String(cause))}. Reinstall Attest.`,
          { cause },
        ),
    }),
    createJsonSchemaCompiler,
  );

/**
 * Imports Ajv on first use. Most runs have no `json_schema` check, and Ajv is about 80 modules,
 * so evaluation loads it only for a definition that needs it. The module loader caches the import.
 */
const loadJsonSchemaCompiler = loadJsonSchemaCompilerFrom(importAjv);

/** Returns the cached validator for a schema object, compiling it on first use. */
const getSchemaValidator = (
  schema: ObjectJsonSchema,
  compileSchemaValidator: JsonSchemaCompiler,
): SchemaValidator => {
  const cached = schemaValidators.get(schema);

  if (cached !== undefined) {
    return cached;
  }

  const validator = compileSchemaValidator(schema);
  schemaValidators.set(schema, validator);

  return validator;
};

/** True when a check needs Ajv; boolean schemas accept or reject everything without it. */
const needsJsonSchemaCompiler = (check: JsonSchemaCheck): boolean => !isBoolean(check.schema);

/**
 * Validates a resolved value with Draft 2020-12 while schema mistakes remain typed metric errors.
 * The caller loads the compiler for any definition with an object schema; see
 * `loadJsonSchemaCompiler`.
 */
const evaluateJsonSchemaCheck = (
  check: JsonSchemaCheck,
  resolution: PathResolution,
  compiler: JsonSchemaCompiler | undefined,
): CheckEvaluation => {
  if (!resolution.found) {
    return pathNotFound(check.path);
  }

  // Boolean schemas accept or reject everything, so they never need Ajv.
  if (isBoolean(check.schema)) {
    return check.schema
      ? { passed: true }
      : {
          passed: false,
          reason: `value at ${check.path} failed JSON Schema validation: boolean schema is false`,
        };
  }

  if (compiler === undefined) {
    // Evaluation loads the compiler whenever a definition has an object schema, so only a caller
    // that skips that step reaches this. It is a programming error and becomes a defect.
    throw new Error(`JSON Schema check at ${check.path} ran without a loaded validator.`);
  }

  const validator = getSchemaValidator(check.schema, compiler);

  if ('$async' in validator.validate && validator.validate.$async === true) {
    return { passed: false, reason: `JSON Schema at ${check.path} must be synchronous` };
  }

  if (validator.validate(resolution.value)) {
    return { passed: true };
  }

  return {
    passed: false,
    reason: `value at ${check.path} failed JSON Schema validation: ${validator.formatErrors(validator.validate.errors)}`,
  };
};

export {
  createJsonSchemaCompiler,
  evaluateJsonSchemaCheck,
  loadJsonSchemaCompiler,
  loadJsonSchemaCompilerFrom,
  needsJsonSchemaCompiler,
  type JsonSchemaCompiler,
};
