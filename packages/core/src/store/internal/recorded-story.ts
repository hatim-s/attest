import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';
import {
  agentRequestSchema,
  evalRunSchema,
  isJsonObject,
  looseStruct,
  parseWithSchemaSync,
  type AgentRequest,
} from '@attest/contracts';

// Read side only. Old story requests stored the previous output but did not record a
// transcript in SQLite. Preserve their identity and existing diagnostics file receipts.
const oldStoryRequest = looseStruct({
  ...agentRequestSchema.schema.fields,
  story: Schema.Struct({
    turn_id: Schema.NonEmptyString,
    turn_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    previous_output: Schema.optional(Schema.Json),
  }),
}).pipe(
  Schema.decodeTo(Schema.toType(agentRequestSchema), {
    decode: SchemaGetter.transform(({ story, ...request }): AgentRequest => ({
      ...request,
      story: { turn_id: story.turn_id, turn_index: story.turn_index, turns: [] },
    })),
    encode: SchemaGetter.transform(({ story, ...request }) => ({
      ...request,
      story: { turn_id: story?.turn_id ?? 'create', turn_index: story?.turn_index ?? 0 },
    })),
  }),
);

const recordedAgentRequestSchema = Schema.Union([agentRequestSchema, oldStoryRequest]);

/** Reads historical eval metadata without changing its stored content hash or effective argv. */
const readRecordedEvalRun = (configJson: string) => {
  const config = parseWithSchemaSync(Schema.Json, JSON.parse(configJson));

  if (
    isJsonObject(config) &&
    isJsonObject(config.snapshot) &&
    isJsonObject(config.effective_command) &&
    isJsonObject(config.effective_command.request)
  ) {
    const { create_only: oldSnapshotMode, ...snapshot } = config.snapshot;
    const { create_only: oldRequestMode, ...request } = config.effective_command.request;

    return parseWithSchemaSync(evalRunSchema, {
      ...config,
      snapshot:
        oldSnapshotMode === undefined
          ? snapshot
          : { ...snapshot, first_turn_only: oldSnapshotMode },
      effective_command: {
        ...config.effective_command,
        request:
          oldRequestMode === undefined ? request : { ...request, first_turn_only: oldRequestMode },
      },
    });
  }

  return parseWithSchemaSync(evalRunSchema, config);
};

export { recordedAgentRequestSchema, readRecordedEvalRun };
