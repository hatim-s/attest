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
  storyTurnReceiptsSchema,
  parseWithSchemaSync,
  type AgentRequest,
} from '@tasdiq/contracts';
import type { CaseRecord } from './record-schema.js';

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

    const { create_only: oldRequestMode, ...oldRequest } = config.effective_command.request;

    // A request used to hold the output format, which `resolved` records too.
    const request = Object.fromEntries(
      Object.entries(oldRequest).filter(([field]) => field !== 'output'),
    );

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

const alphaReceipts = new WeakMap<CaseRecord, typeof storyTurnReceiptsSchema.Type>();

/** Keeps old receipt-only evidence available for local reads without changing the record. */
const rememberAlphaStoryReceipts = (record: CaseRecord, diagnostics: JsonValue): void => {
  if (record.diagnostics.storyTurns !== undefined || !isJsonObject(diagnostics)) return;
  const receipts = parseWithSchema(storyTurnReceiptsSchema, diagnostics.storyTurns);

  if (receipts.ok) alphaReceipts.set(record, receipts.value);
};

/** Returns a minimal receipt for each turn that left crash evidence. */
const readStoryTurnReceipts = (
  record: CaseRecord,
): typeof storyTurnReceiptsSchema.Type | undefined =>
  record.diagnostics.storyTurns?.map(({ turn_id, turn_index, verdict, path }) => ({
    turn_id,
    turn_index,
    verdict,
    path,
  })) ?? alphaReceipts.get(record);

const endedBy = (outcome: JsonValue | undefined) =>
  outcome === 'writer_failed'
    ? 'writer_error'
    : outcome === 'agent_failed'
      ? 'agent_error'
      : 'output';

/** Reads the timestamp and usage fields from evidence written before casing settled. */
const normalizeTurnFields = (entry: { readonly [key: string]: JsonValue }): JsonValue => {
  const { startedAt, durationMs, generated, ...fields } = entry;

  const turn = {
    ...fields,
    started_at: fields.started_at ?? startedAt ?? null,
    duration_ms: fields.duration_ms ?? durationMs ?? null,
  };

  if (!isJsonObject(generated)) return turn;
  const { durationMs: generationDuration, usage, ...generation } = generated;

  const writer = {
    ...generation,
    duration_ms: generation.duration_ms ?? generationDuration ?? null,
  };

  if (!isJsonObject(usage)) return { ...turn, generated: writer };
  const { inputTokens, outputTokens, ...tokens } = usage;
  const input = tokens.input_tokens ?? inputTokens;
  const output = tokens.output_tokens ?? outputTokens;

  const storedUsage = { ...tokens };

  if (input !== undefined) storedUsage.input_tokens = input;

  if (output !== undefined) storedUsage.output_tokens = output;

  return { ...turn, generated: { ...writer, usage: storedUsage } };
};

/** Converts pre-release evidence before decoding current case diagnostics. */
const normalizeAlphaStoryDiagnostics = (value: JsonValue): JsonValue => {
  if (!isJsonObject(value)) return value;

  const { storyEvidence, storyTurns, ...fields } = value;

  if (
    isJsonArray(storyTurns) &&
    storyTurns.some((turn) => isJsonObject(turn) && ('ended_by' in turn || 'outcome' in turn))
  ) {
    return {
      ...fields,
      storyTurns: storyTurns.map((entry) => {
        if (!isJsonObject(entry)) return entry;

        if ('ended_by' in entry) return normalizeTurnFields(entry);
        const { outcome, ...turn } = entry;

        return normalizeTurnFields({ ...turn, ended_by: endedBy(outcome) });
      }),
    };
  }

  if (!isJsonArray(storyEvidence)) return fields;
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
        ended_by: status === 'failed' ? 'writer_error' : 'error' in turn ? 'agent_error' : 'output',
      };

      return normalizeTurnFields(
        generation === undefined ? normalized : { ...normalized, generated: writer },
      );
    }),
  };
};

/** Normalizes JSON rows before decoding them with the current diagnostics schema. */
const recordedStoryDiagnostics = SchemaGetter.transform((value) => {
  const json = parseWithSchema(Schema.Json, value);

  return json.ok ? normalizeAlphaStoryDiagnostics(json.value) : value;
});

export {
  recordedStoryDiagnostics,
  recordedAgentRequestSchema,
  readRecordedEvalRun,
  readStoryTurnReceipts,
  rememberAlphaStoryReceipts,
};
