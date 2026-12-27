import {
  AGENT_PROTOCOL,
  isString,
  mapsCliInput,
  readJsonPointer,
  unsupportedInputPlaceholder,
  type AgentRequest,
  type JsonValue,
  type MappedCliMapping,
} from '@attest/contracts';

import { AgentInvocationError } from '../errors.js';
import { parseJson } from './json-value.js';
import { extractRemoteError } from './remote-error.js';
import { interpolateRequestText, mapRequestBody } from './request-template.js';

const REPLY_EXAMPLE = 'For example, {"protocol":"attest.agent-invocation","output":"hello"}.';

const NATIVE_CLI_JSON_HINT = `. ${REPLY_EXAMPLE} Use --io json when stdout is JSON in another format.`;

type CliResponseHead = { protocol: typeof AGENT_PROTOCOL; trace?: JsonValue };

type MaterializedCli = { command: readonly [string, ...string[]]; stdin: string | undefined };

const inputText = (value: JsonValue): string => (isString(value) ? value : JSON.stringify(value));

/** Builds argv and stdin for native or mapped commands without invoking a shell. */
const materializeCli = (
  argv: readonly string[],
  request: AgentRequest,
  mapping?: MappedCliMapping,
): MaterializedCli => {
  if (mapping !== undefined) {
    const unsupported = unsupportedInputPlaceholder([...argv, mapping.stdin ?? null]);

    if (unsupported !== undefined)
      throw new AgentInvocationError(
        'invalid_envelope',
        `Unsupported CLI placeholder ${unsupported}.`,
      );
  }

  const [executable, ...args] =
    mapping === undefined
      ? argv
      : argv.map((argument) => interpolateRequestText(argument, request, false, true));

  if (executable === undefined || executable.length === 0)
    throw new AgentInvocationError('spawn_failed', 'CLI executable is empty.', {
      retryable: false,
    });

  if (mapping === undefined)
    return { command: [executable, ...args], stdin: JSON.stringify(request) };

  if (!argv.some(mapsCliInput) && !mapsCliInput(mapping.stdin))
    return { command: [executable, ...args], stdin: inputText(request.input) };

  const stdin =
    mapping.stdin === undefined
      ? undefined
      : inputText(mapRequestBody(mapping.stdin, request, undefined, true));

  return { command: [executable, ...args], stdin };
};

/** Prefers a complete JSON document, otherwise selects the last valid JSON line. */
const readMappedJson = (stdout: string): JsonValue => {
  try {
    return parseJson(stdout);
  } catch {
    for (const line of stdout.split(/\r?\n/u).reverse()) {
      if (line.trim() === '') continue;

      try {
        return parseJson(line);
      } catch {
        continue;
      }
    }

    throw new AgentInvocationError(
      'invalid_envelope',
      'CLI stdout contained no JSON document or JSON line.',
    );
  }
};

/** Turns the command's selected stdout value into the shared native response envelope. */
const parseCliOutput = (stdout: string, mapping?: MappedCliMapping): JsonValue => {
  if (stdout.trim() === '')
    throw new AgentInvocationError(
      'invalid_envelope',
      'CLI agent exited successfully but stdout was empty.',
    );

  if (mapping === undefined) {
    try {
      return parseJson(stdout);
    } catch (cause) {
      throw new AgentInvocationError(
        'invalid_envelope',
        `Expected one JSON response on stdout. ${REPLY_EXAMPLE} Use --io text when stdout is plain text.`,
        { cause },
      );
    }
  }

  if (mapping.output.mode === 'text') return { protocol: AGENT_PROTOCOL, output: stdout.trim() };
  const raw = readMappedJson(stdout);
  const trace = readJsonPointer(raw, mapping.trace_pointer);
  const error = readJsonPointer(raw, mapping.error_pointer);
  const response: CliResponseHead = { protocol: AGENT_PROTOCOL };

  if (trace !== undefined) response.trace = trace;

  if (error !== undefined && error !== null) {
    const { code, message } = extractRemoteError(error, 'The command reported an error.');

    return { ...response, error: code === undefined ? { message } : { code, message } };
  }

  const output = readJsonPointer(raw, mapping.output.pointer ?? '');

  if (output === undefined)
    throw new AgentInvocationError(
      'invalid_envelope',
      `CLI response pointer ${JSON.stringify(mapping.output.pointer)} found nothing.`,
    );

  return { ...response, output };
};

export { materializeCli, NATIVE_CLI_JSON_HINT, parseCliOutput };
