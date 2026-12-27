import { stripStruct } from '@attest/contracts';
import * as Schema from 'effect/Schema';

/** Portable token counts, kept when the selected provider reports them. */
const usageSchema = stripStruct({
  inputTokens: Schema.optional(Schema.Finite),
  outputTokens: Schema.optional(Schema.Finite),
});

/** One provider attempt, kept so a retried structured response stays reproducible. */
const attemptSchema = stripStruct({
  rawResponse: Schema.Json,
  usage: Schema.optional(usageSchema),
  error: Schema.optional(Schema.String),
});

/**
 * Everything needed to reproduce one model call. Provider credentials are deliberately absent so
 * records stay safe to persist and render.
 */
const modelRecordSchema = stripStruct({
  request: stripStruct({
    model: Schema.String,
    system: Schema.String,
    user: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
  }),
  rawResponse: Schema.Json,
  usage: Schema.optional(usageSchema),
  attempts: Schema.Array(attemptSchema),
});

type ModelUsage = typeof usageSchema.Type;

type ModelAttempt = typeof attemptSchema.Type;

type ModelRecord = typeof modelRecordSchema.Type;

export { modelRecordSchema, type ModelUsage, type ModelAttempt, type ModelRecord };
