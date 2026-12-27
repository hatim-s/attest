import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { parseWithSchemaSync } from '@attest/contracts';

import { sensitiveFieldValues } from '../agent/adapter/evidence-redaction.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';
import { resolveWriterSecrets } from './eval-turn-writer.js';

/**
 * Lists the values to hide in the record of a case whose agent never started, so it hides what a
 * case that ran hides. Nothing is invoked, and a binding that cannot be resolved adds no value.
 */
const resolveCaseSecrets = Effect.fn('resolveCaseSecrets')(function* (
  payload: ResolvedEvalCaseInput,
  projectRoot: string,
) {
  const agent = yield* resolveWriterSecrets({ agent: payload.agent }, projectRoot);
  const writer = yield* resolveWriterSecrets(payload.turnWriter, projectRoot);

  return [
    ...agent,
    ...writer,
    ...sensitiveFieldValues(parseWithSchemaSync(Schema.Json, payload.case)),
  ];
});

export { resolveCaseSecrets };
