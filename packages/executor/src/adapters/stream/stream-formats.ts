import {
  AGENT_PROTOCOL,
  isString,
  readJsonPointer,
  type JsonValue,
  type StreamFormat,
} from '@attest/contracts';

import { extractRemoteError } from '../../internal/remote-error.js';
import type { TerminalExtractor } from './stream-terminal.js';

type StreamEventFormat = {
  text: (event: JsonValue) => JsonValue | undefined;
  terminal: (event: JsonValue) => boolean;
  error: (event: JsonValue) => JsonValue | undefined;
  skip?: string;
};

const eventType = (event: JsonValue) => readJsonPointer(event, '/type');

const formats: Record<StreamFormat, StreamEventFormat> = {
  'openai-chat': {
    text: (event) => readJsonPointer(event, '/choices/0/delta/content'),
    terminal: (event) => isString(readJsonPointer(event, '/choices/0/finish_reason')),
    error: (event) => readJsonPointer(event, '/error'),
    skip: '[DONE]',
  },
  'ai-sdk-ui': {
    text: (event) =>
      eventType(event) === 'text-delta' ? readJsonPointer(event, '/delta') : undefined,
    terminal: (event) => eventType(event) === 'finish',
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
    error: (event) =>
      eventType(event) === 'error'
        ? (readJsonPointer(event, '/error') ?? 'The stream reported an error.')
        : undefined,
  },
};

/** Joins text from one provider-specific stream, retaining the partial answer for EOF errors. */
const createFormatExtractor = (format: StreamFormat): TerminalExtractor => {
  const mapping = formats[format];
  let output = '';

  return {
    partial: () => output,
    skip: (line) => line.trim() === mapping.skip,
    accept: (event) => {
      const error = mapping.error(event);

      if (error !== undefined && error !== null)
        return {
          protocol: AGENT_PROTOCOL,
          error: extractRemoteError(error, 'The streaming agent reported an error.'),
        };
      const text = mapping.text(event);

      if (isString(text)) output += text;

      return mapping.terminal(event) ? { protocol: AGENT_PROTOCOL, output } : undefined;
    },
  };
};

export { createFormatExtractor };
