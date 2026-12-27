import {
  AGENT_PROTOCOL,
  isString,
  isJsonArray,
  isJsonObject,
  mapsInput,
  readJsonPointer,
  type AgentRequest,
  type JsonValue,
  type MappedCliMapping,
} from '@tasdiq/contracts';

import { AgentInvocationError } from '../errors.js';
import { parseJson } from './json-value.js';
import { extractRemoteError } from './remote-error.js';
import { interpolateRequestText, mapRequestBody } from './request-template.js';

const REPLY_EXAMPLE = 'For example, {"protocol":"tasdiq.agent-invocation","output":"hello"}.';

const NATIVE_CLI_JSON_HINT = `. ${REPLY_EXAMPLE} Use --stdout json when stdout is JSON in another format.`;

type CliResponseHead = { protocol: typeof AGENT_PROTOCOL; trace?: JsonValue };

type MaterializedCli = { command: readonly [string, ...string[]]; stdin: string | undefined };

const inputText = (value: JsonValue): string => (isString(value) ? value : JSON.stringify(value));

/** Builds argv and stdin for native or mapped commands without invoking a shell. */
const materializeCli = (
  argv: readonly string[],
  request: AgentRequest,
  mapping?: MappedCliMapping,
): MaterializedCli => {
  if (argv[0]?.includes('{{'))
    throw new AgentInvocationError('spawn_failed', 'The executable must be fixed.', {
      retryable: false,
    });

  const [executable, ...args] =
    mapping === undefined
      ? argv
      : argv.map((argument) =>
          interpolateRequestText(argument, request, { allowStructured: true }),
        );

  if (executable === undefined || executable.length === 0)
    throw new AgentInvocationError('spawn_failed', 'CLI executable is empty.', {
      retryable: false,
    });

  if ([executable, ...args].some((argument) => argument.includes('\0')))
    throw new AgentInvocationError('spawn_failed', 'A CLI argument contains a NUL byte.', {
      retryable: false,
    });

  if (mapping === undefined)
    return { command: [executable, ...args], stdin: JSON.stringify(request) };

  if (mapping.stdin === undefined && !argv.some(mapsInput))
    return { command: [executable, ...args], stdin: inputText(request.input) };

  const stdin =
    mapping.stdin === undefined
      ? undefined
      : inputText(mapRequestBody(mapping.stdin, request, { allowStructured: true }));

  return { command: [executable, ...args], stdin };
};

/** Finds the only possible trailing container without reparsing overlapping suffixes. */
const trailingContainerStart = (text: string): number | undefined => {
  const end = text.trimEnd().length - 1;

  if (text[end] !== '}' && text[end] !== ']') return undefined;
  const closing: string[] = [];
  let quoted = false;

  for (let index = end; index >= 0; index -= 1) {
    const character = text[index];

    if (character === '"') {
      let before = index - 1;

      while (text[before] === '\\') before -= 1;

      if ((index - before) % 2 === 1) quoted = !quoted;
      index = before + 1;
    } else if (!quoted) {
      if (character === '}' || character === ']') closing.push(character);
      else if (character === '{' || character === '[') {
        if (closing.pop() !== (character === '{' ? '}' : ']')) return undefined;

        if (closing.length === 0)
          return index === 0 || text[index - 1] === '\n' ? index : undefined;
      }
    }
  }
};

/** Accepts a full document, a trailing container, or a single column-zero container line. */
const readCliJson = (stdout: string, native: boolean): JsonValue => {
  try {
    return parseJson(stdout);
  } catch {
    const start = trailingContainerStart(stdout);
    const trailing = start === undefined ? undefined : parseContainer(stdout.slice(start), native);

    if (trailing !== undefined) return trailing;

    const lines = stdout.split(/\r?\n/u);

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];

      if (line === undefined || (line[0] !== '{' && line[0] !== '[')) continue;
      const parsed = parseContainer(line, native);

      if (parsed !== undefined) return parsed;
    }

    throw new AgentInvocationError(
      'invalid_envelope',
      native
        ? `Expected one JSON response on stdout. ${REPLY_EXAMPLE} Use --stdout text when stdout is plain text.`
        : 'CLI stdout contained no JSON document.',
    );
  }
};

const parseContainer = (source: string, native: boolean): JsonValue | undefined => {
  try {
    const parsed = parseJson(source);

    if (native)
      return isJsonObject(parsed) && parsed.protocol === AGENT_PROTOCOL ? parsed : undefined;

    if (isJsonObject(parsed) || isJsonArray(parsed)) return parsed;
  } catch {
    return undefined;
  }
};

/** Turns the command's selected stdout value into the shared native response envelope. */
const parseCliOutput = (stdout: string, mapping?: MappedCliMapping): JsonValue => {
  if (stdout.trim() === '')
    throw new AgentInvocationError(
      'invalid_envelope',
      'CLI agent exited successfully but stdout was empty.',
    );

  if (mapping === undefined) return readCliJson(stdout, true);

  if (mapping.stdout === 'text') return { protocol: AGENT_PROTOCOL, output: stdout.trim() };

  const raw = readCliJson(stdout, false);
  const { extraction } = mapping;
  const trace = readJsonPointer(raw, extraction?.trace_pointer);
  const error = readJsonPointer(raw, extraction?.error_pointer);
  const response: CliResponseHead = { protocol: AGENT_PROTOCOL };

  if (trace !== undefined) response.trace = trace;

  if (error !== undefined && error !== null) {
    const { code, message } = extractRemoteError(error, 'The command reported an error.');

    return { ...response, error: code === undefined ? { message } : { code, message } };
  }

  const output = readJsonPointer(raw, extraction?.result_pointer ?? '');

  if (output === undefined)
    throw new AgentInvocationError(
      'invalid_envelope',
      `--response-pointer ${JSON.stringify(extraction?.result_pointer)} found nothing. The reply has these keys: ${isJsonObject(raw) ? JSON.stringify(Object.keys(raw).slice(0, 20)) : 'none'}.`,
    );

  return { ...response, output };
};

/** Decodes stdout without silently replacing malformed bytes. */
const decodeCliStdout = (bytes: Uint8Array): string => {
  const decoder = new TextDecoder('utf-8', { fatal: true });

  try {
    return decoder.decode(bytes);
  } catch {
    let sequenceOffset = 0;

    try {
      for (const [index, byte] of bytes.entries()) {
        if ((byte & 0xc0) !== 0x80) sequenceOffset = index;
        decoder.decode(bytes.subarray(index, index + 1), { stream: true });
      }

      decoder.decode();
    } catch {
      throw new AgentInvocationError(
        'invalid_envelope',
        `CLI stdout is not UTF-8 at byte offset ${sequenceOffset}.`,
      );
    }

    throw new AgentInvocationError('invalid_envelope', 'CLI stdout is not UTF-8.');
  }
};

export { decodeCliStdout, materializeCli, NATIVE_CLI_JSON_HINT, parseCliOutput };
