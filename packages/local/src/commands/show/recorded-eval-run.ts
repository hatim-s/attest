import {
  EVAL_RUN_SCHEMA_ID,
  evalRunSchema,
  parseWithSchema,
  type EvalRun,
} from '@attest/contracts';
import type { RunRecord } from '@attest/core';
import * as Schema from 'effect/Schema';

/** Reads what an eval run was asked to do. Runs of another kind, or unreadable ones, give nothing. */
const recordedEvalRun = (run: RunRecord): EvalRun | undefined => {
  if (run.schemaId !== EVAL_RUN_SCHEMA_ID) return undefined;
  const parsed = parseWithSchema(Schema.fromJsonString(evalRunSchema), run.configJson);

  return parsed.ok ? parsed.value : undefined;
};

export { recordedEvalRun };
