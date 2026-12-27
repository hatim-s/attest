import type { AgentResponseCandidate } from '../../internal/agent-response-candidate.js';
import { isDeepStrictEqual } from 'node:util';

import {
  readJsonPointer,
  AGENT_PROTOCOL,
  isBoolean,
  isJsonArray,
  isNumber,
  isString,
  type JsonValue,
} from '@tasdiq/contracts';

import { AgentInvocationError } from '../../errors.js';
import { extractRemoteError } from '../../internal/remote-error.js';
import { createFormatExtractor } from './stream-formats.js';
import type { StreamAgentResource } from './stream-adapter.js';

/** Maps application events to a terminal envelope, or undefined while the stream continues. */
type TerminalExtractor = {
  accept: (raw: JsonValue, eventName: string | undefined) => AgentResponseCandidate | undefined;
  partial: () => string;
  truncated?: () => boolean;
  skip?: (source: string) => boolean;
};

const invalid = (message: string): AgentInvocationError =>
  new AgentInvocationError('invalid_envelope', message);

/**
 * Creates the per-attempt extractor. It owns incremental output so chunks from earlier events
 * can become the result when the terminal event has no result of its own.
 */
const createTerminalExtractor = (agent: StreamAgentResource): TerminalExtractor => {
  const { transport } = agent;

  if (transport.format !== 'custom')
    return createFormatExtractor(
      transport.format,
      (agent.redaction?.event_pointers?.length ?? 0) === 0,
    );
  let incrementalText = '';
  const incrementalArray: JsonValue[] = [];

  const accumulate = (payload: JsonValue): void => {
    const pointer = transport.incremental_output_pointer;

    if (pointer === undefined) return;
    const chunk = readJsonPointer(payload, pointer);

    if (transport.incremental_output_mode === 'text') {
      if (chunk === undefined || chunk === null) return;

      if (!isString(chunk)) {
        let type = 'object';

        if (isJsonArray(chunk)) type = 'array';

        if (isNumber(chunk)) type = 'number';

        if (isBoolean(chunk)) type = 'boolean';
        throw invalid(
          `Streaming text delta pointer ${JSON.stringify(pointer)} selected a value of type ${type}. Expected a string.`,
        );
      }

      incrementalText += chunk;

      return;
    }

    if (chunk === undefined) throw invalid('Streaming array accumulation requires JSON chunks.');
    incrementalArray.push(chunk);
  };

  const terminalOutput = (payload: JsonValue): JsonValue | undefined => {
    const extracted = readJsonPointer(payload, transport.result_pointer);

    if (extracted !== undefined || transport.incremental_output_pointer === undefined) {
      return extracted;
    }

    return transport.incremental_output_mode === 'array' ? incrementalArray : incrementalText;
  };

  const accept: TerminalExtractor['accept'] = (raw, eventName) => {
    if (transport.event_name !== undefined && eventName !== transport.event_name) return undefined;

    const payload =
      transport.event_data_pointer === undefined
        ? raw
        : readJsonPointer(raw, transport.event_data_pointer);

    if (payload === undefined)
      throw invalid(
        `Streaming event data pointer ${JSON.stringify(transport.event_data_pointer)} found nothing.`,
      );
    accumulate(payload);
    const terminal = readJsonPointer(payload, transport.terminal_pointer);

    if (!transport.terminal_values.some((value) => isDeepStrictEqual(value, terminal))) {
      return undefined;
    }

    const error = readJsonPointer(payload, transport.error_pointer);
    const trace = readJsonPointer(payload, transport.trace_pointer);
    const traceField = trace === undefined ? {} : { trace };

    if (error !== undefined && error !== null) {
      return {
        protocol: AGENT_PROTOCOL,
        error: extractRemoteError(error, 'The streaming agent reported an error.'),
        ...traceField,
      };
    }

    const output = terminalOutput(payload);

    if (output === undefined)
      throw invalid(
        `Streaming result pointer ${JSON.stringify(transport.result_pointer)} found nothing in the terminal event.`,
      );

    return { protocol: AGENT_PROTOCOL, output, ...traceField };
  };

  return { accept, partial: () => incrementalText };
};

export { createTerminalExtractor, type TerminalExtractor };
