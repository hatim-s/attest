import {
  AGENT_PROTOCOL,
  isString,
  isJsonArray,
  isJsonObject,
  readJsonPointer,
  type JsonValue,
  type StreamFormat,
} from '@tasdiq/contracts';

import { extractRemoteError } from '../../internal/remote-error.js';
import type { TerminalExtractor } from './stream-terminal.js';

type StreamEventFormat = {
  text: (event: JsonValue) => JsonValue | undefined;
  terminal: (event: JsonValue) => boolean;
  reason: (event: JsonValue) => JsonValue | undefined;
  failures: readonly string[];
  limit: string;
  error: (event: JsonValue) => JsonValue | undefined;
  skip?: string;
};

const eventType = (event: JsonValue) => readJsonPointer(event, '/type');

/** Selects the first authored choice by its protocol index, independent of array order. */
const openAiChoice = (event: JsonValue) => {
  const choices = readJsonPointer(event, '/choices');

  return isJsonArray(choices)
    ? choices.find((choice) => isJsonObject(choice) && choice.index === 0)
    : undefined;
};

const openAiReason = (event: JsonValue) =>
  readJsonPointer(openAiChoice(event) ?? null, '/finish_reason');

const formats: Record<StreamFormat, StreamEventFormat> = {
  'openai-chat': {
    text: (event) => readJsonPointer(openAiChoice(event) ?? null, '/delta/content'),
    terminal: (event) => isString(openAiReason(event)),
    reason: openAiReason,
    failures: ['content_filter'],
    limit: 'length',
    error: (event) => readJsonPointer(event, '/error'),
    skip: '[DONE]',
  },
  'ai-sdk-ui': {
    text: (event) =>
      eventType(event) === 'text-delta' ? readJsonPointer(event, '/delta') : undefined,
    terminal: (event) => ['finish', 'abort'].some((kind) => eventType(event) === kind),
    reason: (event) =>
      eventType(event) === 'abort' ? 'abort' : readJsonPointer(event, '/finishReason'),
    failures: ['error', 'abort', 'content-filter'],
    limit: 'length',
    error: (event) =>
      eventType(event) === 'error'
        ? (readJsonPointer(event, '/errorText') ?? 'The stream reported an error.')
        : undefined,
    skip: '[DONE]',
  },
  'anthropic-messages': {
    text: (event) =>
      eventType(event) === 'content_block_delta' &&
      readJsonPointer(event, '/delta/type') === 'text_delta'
        ? readJsonPointer(event, '/delta/text')
        : undefined,
    terminal: (event) => eventType(event) === 'message_stop',
    reason: (event) =>
      eventType(event) === 'message_delta'
        ? readJsonPointer(event, '/delta/stop_reason')
        : undefined,
    failures: ['refusal'],
    limit: 'max_tokens',
    error: (event) =>
      eventType(event) === 'error'
        ? (readJsonPointer(event, '/error') ?? 'The stream reported an error.')
        : undefined,
  },
};

/** Joins text from one provider-specific stream, retaining the partial answer for EOF errors. */
const createFormatExtractor = (
  format: StreamFormat,
  includeDetails: boolean,
): TerminalExtractor => {
  const mapping = formats[format];
  let output = '';
  let reason: string | undefined;

  return {
    partial: () => output,
    truncated: () => reason === mapping.limit,
    skip: (line) => line.trim() === mapping.skip,
    accept: (event) => {
      const error = mapping.error(event);
      const fallback = 'The streaming agent reported an error.';

      if (error !== undefined && error !== null)
        return {
          protocol: AGENT_PROTOCOL,
          error: extractRemoteError(includeDetails ? error : null, fallback),
        };

      const text = mapping.text(event);
      const currentReason = mapping.reason(event);

      if (isString(currentReason)) reason = currentReason;

      if (isString(text)) output += text;

      if (!mapping.terminal(event)) return undefined;

      if (reason !== undefined && mapping.failures.includes(reason)) {
        const detail =
          includeDetails && reason === 'abort' ? readJsonPointer(event, '/reason') : undefined;

        const message = isString(detail)
          ? `The provider aborted the stream. ${detail}`
          : `The provider ended the stream with reason ${reason}.`;

        return { protocol: AGENT_PROTOCOL, error: { code: reason, message } };
      }

      return { protocol: AGENT_PROTOCOL, output };
    },
  };
};

export { createFormatExtractor };
