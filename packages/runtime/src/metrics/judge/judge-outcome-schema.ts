import { stripStruct } from '@tasdiq/contracts';
import { modelRecordSchema, type ModelRecord } from '../../model-call/model-record.js';
import { judgeResponseSchema } from './rubric-prompt.js';

/** Validates cached judge outcomes before they enter metric evaluation. */
const judgeOutcomeSchema = stripStruct({
  verdict: judgeResponseSchema,
  record: modelRecordSchema,
});

type JudgeRecord = ModelRecord;

/** Couples the semantic verdict with its reproducibility evidence. */
type JudgeOutcome = typeof judgeOutcomeSchema.Type;

export { judgeOutcomeSchema, type JudgeOutcome, type JudgeRecord };
