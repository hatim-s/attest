import { ulidSchema, nonnegativeIntegerSchema, httpUrlSchema } from '../schema/scalars.js';
import { looseStruct } from '../schema/objects.js';
import * as Schema from 'effect/Schema';

import type { Trace } from '../trace/protocol.js';
import { AGENT_PROTOCOL } from '../schema/identifiers.js';
import { inlineArtifactSchema } from './artifact.js';

const storyTurnIdentitySchema = Schema.Struct({
  turn_id: Schema.NonEmptyString,
  turn_index: nonnegativeIntegerSchema,
});

const storyTranscriptSchema = Schema.Array(
  Schema.Struct({
    turn_id: Schema.NonEmptyString,
    input: Schema.Json,
    output: Schema.Json,
  }),
);

const storyCorrectionSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/\S/u)),
  instruction: Schema.String.check(Schema.isPattern(/\S/u)),
});

const storyTurnSchema = Schema.Struct({
  ...storyTurnIdentitySchema.fields,
  turns: storyTranscriptSchema,
});

const turnWriterInputSchema = Schema.Struct({
  instructions: Schema.String,
  turns: storyTranscriptSchema,
  corrections: Schema.Array(storyCorrectionSchema),
});

type TurnWriterInput = typeof turnWriterInputSchema.Type;

type StoryCorrection = typeof storyCorrectionSchema.Type;

/** Where and how an async agent posts its `attest.agent-completion`; only callback runs send it. */
const agentCallbackSchema = Schema.Struct({
  // Callback receivers may use loopback IP addresses.
  url: httpUrlSchema,
  token: Schema.NonEmptyString,
});

/**
 * Encodes docs/specs/agent-contract.md request envelope and accepts additive request fields.
 */
const agentRequestSchema = looseStruct({
  protocol: Schema.Literal(AGENT_PROTOCOL),
  run_id: ulidSchema,
  case_id: Schema.String,
  input: Schema.Json,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  story: Schema.optional(
    Schema.Struct({
      ...storyTurnSchema.fields,
      corrections: Schema.optional(Schema.Array(storyCorrectionSchema)),
    }),
  ),
  callback: Schema.optional(agentCallbackSchema),
});

/** Represents a validated invocation request sent to an agent transport. */
type AgentRequest = typeof agentRequestSchema.Type;

type AgentCallback = typeof agentCallbackSchema.Type;

/** The error an agent reports instead of an output. */
const agentErrorSchema = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(Schema.String),
});

/** Fields interpreted the same way for synchronous responses and callback completions. */
const agentOutcomeFields = {
  output: Schema.optional(Schema.Json),
  error: Schema.optional(agentErrorSchema),
  // Left unvalidated here so a malformed optional trace degrades to a warning in parseAgentResponse.
  trace: Schema.optional(Schema.Unknown),
};

const agentResponseFields = {
  protocol: Schema.Literal(AGENT_PROTOCOL),
  ...agentOutcomeFields,
  artifacts: Schema.optional(Schema.Array(inlineArtifactSchema)),
};

/**
 * Requires exactly one terminal outcome. Shared by responses and completions so both envelopes
 * report the same issue for the same mistake.
 */
const refineSingleOutcome = (
  envelope: { output?: unknown; error?: unknown },
  context: Schema.FilterIssue[],
): void => {
  const outcomeCount = ['output', 'error'].filter((field) => Object.hasOwn(envelope, field)).length;

  if (outcomeCount === 1 && (envelope.output !== undefined || envelope.error !== undefined)) {
    return;
  }

  context.push({
    path: ['output'],
    issue: 'exactly one of output or error must be present',
  });
};

/**
 * Encodes docs/specs/agent-contract.md response envelope. Agents may add vendor fields, and a
 * response must carry exactly one terminal outcome.
 */
const agentResponseSchema = looseStruct(agentResponseFields).check(
  Schema.makeFilter((value) => {
    const issues: Schema.FilterIssue[] = [];
    refineSingleOutcome(value, issues);

    return issues;
  }),
);

type AgentResponseFields = Schema.Struct.Type<typeof agentResponseFields>;

type AgentResponseBase = Omit<AgentResponseFields, 'output' | 'error' | 'trace'> & {
  trace?: Trace;
};

/** Represents a validated agent response with exactly one terminal outcome and a valid trace. */
type AgentResponse =
  | (AgentResponseBase & Required<Pick<AgentResponseFields, 'output'>>)
  | (AgentResponseBase & Required<Pick<AgentResponseFields, 'error'>>);

type AgentSuccessResponse = Extract<AgentResponse, { output: unknown }>;

type AgentErrorResponse = Extract<AgentResponse, { error: unknown }>;

/**
 * An error envelope completes the transport but carries no output, so metrics skip it and the
 * case verdict is an error rather than a failure. Generic so a stored record, which types only the
 * envelope's error field, reads the same rule as a live response.
 */
const isAgentErrorResponse = <Response extends object>(
  response: Response,
): response is Extract<Response, { error: object }> =>
  'error' in response && response.error !== undefined;

export {
  storyTurnSchema,
  storyTurnIdentitySchema,
  storyCorrectionSchema,
  turnWriterInputSchema,
  type StoryCorrection,
  type TurnWriterInput,
  agentCallbackSchema,
  agentErrorSchema,
  agentOutcomeFields,
  agentRequestSchema,
  agentResponseSchema,
  isAgentErrorResponse,
  refineSingleOutcome,
  type AgentCallback,
  type AgentErrorResponse,
  type AgentRequest,
  type AgentResponse,
  type AgentSuccessResponse,
};
