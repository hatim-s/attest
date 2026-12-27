import {
  parseWithSchemaSync,
  CLI_RESULT_SCHEMA_ID,
  cliFailureResultSchema,
  cliSuccessResultSchema,
  type CliError,
  type CliFailureResult,
  type CliSuccessResult,
  type CliWarning,
} from '@attest/contracts';

type CliResultOptions = {
  projectHashBefore?: string | null;
  projectHashAfter?: string | null;
  warnings?: CliWarning[];
};

// Both documents pass through JSON before validation. A typed result may hold a key set to undefined,
// which JSON leaves out and the schemas reject.

/** Builds a validated success document; commands that never read a project report null hashes. */
// BOUNDARY: Command-owned result values are validated by cliSuccessResultSchema before they reach terminal JSON output.
const createCliSuccessResult = (
  command: string,
  result: unknown,
  options: CliResultOptions = {},
): CliSuccessResult =>
  parseWithSchemaSync(
    cliSuccessResultSchema,
    JSON.parse(
      JSON.stringify({
        schema: CLI_RESULT_SCHEMA_ID,
        ok: true,
        command,
        project_hash_before: options.projectHashBefore ?? null,
        project_hash_after: options.projectHashAfter ?? null,
        result,
        warnings: options.warnings ?? [],
      }),
    ),
  );

/** Builds a validated failure document from an already sanitized CLI error. */
const createCliFailureResult = (command: string, error: CliError): CliFailureResult =>
  parseWithSchemaSync(
    cliFailureResultSchema,
    JSON.parse(
      JSON.stringify({
        schema: CLI_RESULT_SCHEMA_ID,
        ok: false,
        command,
        error,
      }),
    ),
  );

/** Serializes one result document as a single line with no terminal decoration. */
const serializeCliResult = (result: CliSuccessResult | CliFailureResult): string =>
  JSON.stringify(result);

export { createCliFailureResult, createCliSuccessResult, serializeCliResult };
