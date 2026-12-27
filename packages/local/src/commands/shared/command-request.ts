import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  parseWithSchema,
  COMMAND_REQUEST_SCHEMA_ID,
  commandRequestSchema,
  IDENTIFIER_LIMIT,
  isString,
  type CommandRequest,
} from '@tasdiq/contracts';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { parseJsonText, readSourceText } from '../../internal/source-text.js';
import { invalidRequest } from './invalid-request.js';

type CommandRequestFor<TCommand extends CommandRequest['command']> = Extract<
  CommandRequest,
  { command: TCommand }
>;

type ReadCommandRequestOptions = {
  readStdin: () => Promise<string>;
  workingDirectory: string;
};

type ReadRequestDocumentOptions = ReadCommandRequestOptions & {
  /** Repair hint for a document that is not valid JSON. */
  hint: string;
};

/** Quotes what a document holds in a field, or says that it holds nothing fit to repeat. */
// BOUNDARY: The field comes from an untrusted document and is only described.
const describeHeaderValue = (value: unknown): string => {
  if (value === undefined) return 'is missing';

  return isString(value) && value.length <= IDENTIFIER_LIMIT
    ? `is ${JSON.stringify(value)}`
    : 'is not a name';
};

/**
 * Checks the two fields that say which request a document is. The full schema is a union of every
 * request, so a wrong name there fails with a list of all of them.
 */
// BOUNDARY: The document is untrusted JSON; the full schema validates it after this check.
const assertRequestHeader = (command: string, value: unknown, source: CallerPath | undefined) => {
  const fields = parseWithSchema(Schema.Record(Schema.String, Schema.Unknown), value);

  if (!fields.ok) {
    return Effect.fail(
      new LocalError('cli_usage', 'The command request must be one JSON object.', {
        path: source,
        hint: `Start with \`{"schema": "${COMMAND_REQUEST_SCHEMA_ID}", "command": "${command}"}\`.`,
      }),
    );
  }

  const wrong = [
    { field: 'schema', expected: COMMAND_REQUEST_SCHEMA_ID, elsewhere: '' },
    {
      field: 'command',
      expected: command,
      elsewhere: ' `tasdiq help` lists every command, and each one reads its own request.',
    },
  ].find(({ expected, field }) => fields.value[field] !== expected);

  if (wrong === undefined) return Effect.void;
  const { elsewhere, expected, field } = wrong;

  return Effect.fail(
    new LocalError(
      'cli_usage',
      `\`${field}\` in the command request ${describeHeaderValue(fields.value[field])}.`,
      { path: `/${field}`, hint: `Set \`${field}\` to \`${expected}\`.${elsewhere}` },
    ),
  );
};

/** Validates one command request document or flag draft and checks it targets `command`. */
const parseCommandRequest = Effect.fn('parseCommandRequest')(
  // BOUNDARY: CLI command documents are untrusted JSON; commandRequestSchema validates the complete document and expected command discriminant.
  function* <TCommand extends CommandRequest['command']>(
    command: TCommand,
    value: unknown,
    source: CallerPath | undefined,
  ) {
    yield* assertRequestHeader(command, value, source);
    const parsed = parseWithSchema(commandRequestSchema, value);

    if (!parsed.ok) {
      const { issues } = parsed.error;

      return yield* invalidRequest({ command, document: value, issues, source });
    }

    // SAFETY: The complete request schema passed, and assertRequestHeader compared its command with the generic argument.
    return parsed.value as CommandRequestFor<TCommand>;
  },
);

/**
 * Validates a request built from CLI flags through the same published schema as `--from-json`,
 * so both input routes reach the command with one shape.
 */
// BOUNDARY: CLI authored drafts are validated through parseCommandRequest before returning a normalized command request.
const validateCommandRequest = <TCommand extends CommandRequest['command']>(
  command: TCommand,
  value: unknown,
) => parseCommandRequest(command, value, undefined);

/**
 * Reads one `--from-json` document from a file or stdin without validating it, for callers that
 * inspect the document before choosing a schema.
 */
const readRequestDocument = Effect.fn('readRequestDocument')(function* (
  source: string,
  options: ReadRequestDocumentOptions,
) {
  const text = yield* readSourceText(source, { ...options, path: '--from-json' });

  return yield* parseJsonText(text, { path: '--from-json', hint: options.hint });
});

/** Reads one `--from-json` request document from a file or stdin and validates it. */
const readCommandRequest = Effect.fn('readCommandRequest')(function* <
  TCommand extends CommandRequest['command'],
>(command: TCommand, source: string, options: ReadCommandRequestOptions) {
  const value = yield* readRequestDocument(source, {
    ...options,
    hint: `Provide one ${COMMAND_REQUEST_SCHEMA_ID} ${command} document.`,
  });

  return yield* parseCommandRequest(command, value, '--from-json');
});

export { readCommandRequest, readRequestDocument, validateCommandRequest };
