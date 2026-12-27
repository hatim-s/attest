import { EVAL_RUN_SCHEMA_ID, SchemaDecodeError, type EvalRun } from '@tasdiq/contracts';
import { readRecordedEvalRun, type RunRecord } from '@tasdiq/core';

/** Reads known run metadata, including the first-turn mode saved by alpha builds. */
const recordedEvalRun = (run: RunRecord): EvalRun | undefined => {
  if (run.schemaId !== EVAL_RUN_SCHEMA_ID) return undefined;

  try {
    return readRecordedEvalRun(run.configJson);
  } catch (error) {
    if (error instanceof SchemaDecodeError || error instanceof SyntaxError) return undefined;
    throw error;
  }
};

export { recordedEvalRun };
