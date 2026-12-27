import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';
import {
  agentRequestSchema,
  evalRunSchema,
  isJsonObject,
  isJsonArray,
  type JsonValue,
  parseWithSchema,
  looseStruct,
  storyCorrectionSchema,
  parseWithSchemaSync,
  type AgentRequest,
} from '@attest/contracts';

// Read side only. Remove this module once pre-release story databases have been retired.
// The first alpha format stored a previous output instead of a full history.
const oldStoryRequest = looseStruct({
  ...agentRequestSchema.schema.fields,
  story: Schema.Struct({
    turn_id: Schema.NonEmptyString,
    turn_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    turns: Schema.optional(
      Schema.Array(
        Schema.Struct({
          turn_id: Schema.String,
          input: Schema.Json,
          output: Schema.Json,
        }),
      ),
    ),
    corrections: Schema.optional(Schema.Array(storyCorrectionSchema)),
    previous_output: Schema.optional(Schema.Json),
  }),
}).pipe(
  Schema.decodeTo(Schema.toType(agentRequestSchema), {
    decode: SchemaGetter.transform(({ story, ...request }): AgentRequest => ({
      ...request,
      story: {
        turn_id: story.turn_id,
        turn_index: story.turn_index,
        history: story.turns ?? [],
        corrections: story.corrections ?? [],
      },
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

/** Remove once pre-release story databases have been retired. */
const normalizeAlphaStoryDiagnostics = (value: JsonValue): JsonValue => {
  if (!isJsonObject(value)) return value;

  const { storyEvidence, storyTurns, ...fields } = value;

  if (isJsonArray(storyEvidence)) {
    const receipts = isJsonArray(storyTurns) ? storyTurns : [];

    return {
      ...fields,
      storyTurns: storyEvidence.map((entry, index) => {
        if (!isJsonObject(entry)) return entry;
        const { generated, ...turn } = entry;
        const receipt = receipts[index];
        const path = isJsonObject(receipt) ? (receipt.path ?? null) : null;
        const generation = isJsonObject(generated) ? generated : undefined;
        const { status, ...writer } = generation ?? {};

        const normalized = {
          ...turn,
          path,
          outcome:
            status === 'failed' ? 'writer_failed' : 'error' in turn ? 'agent_failed' : 'completed',
        };

        return generation === undefined ? normalized : { ...normalized, generated: writer };
      }),
    };
  }

  return isJsonArray(storyTurns) &&
    storyTurns.some((turn) => isJsonObject(turn) && !('outcome' in turn))
    ? { ...fields, alphaStoryReceipts: storyTurns }
    : value;
};

/** Normalizes JSON rows before decoding them with the current diagnostics schema. */
const recordedStoryDiagnostics = SchemaGetter.transform((value) => {
  const json = parseWithSchema(Schema.Json, value);

  return json.ok ? normalizeAlphaStoryDiagnostics(json.value) : value;
});

export { recordedStoryDiagnostics, recordedAgentRequestSchema, readRecordedEvalRun };
