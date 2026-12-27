import { parseWithSchemaSync } from '@tasdiq/contracts';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import { LocalError, type CallerPath } from '../errors/index.js';
import { errnoCode } from './errno-code.js';

type ReadSourceTextOptions = {
  /** The flag, argument or request field that named the source, such as `--from-json`. */
  path: CallerPath;
  readStdin: () => Promise<string>;
  workingDirectory: string;
};

type ParseJsonTextOptions = {
  hint?: string;
  path: CallerPath;
};

/** An opening brace, bracket or quote says that the author meant JSON. */
const looksLikeJson = (value: string): boolean => /^\s*[{["]/u.test(value);

/** Names what held the text: the flag or argument itself, or the source of an import request. */
const describePath = (path: CallerPath): string => (path.startsWith('/') ? 'The source' : path);

/** Says why a source could not be read, and never repeats a document that was typed as a path. */
const unreadableSource = (source: string, path: CallerPath, cause: unknown): LocalError => {
  if (looksLikeJson(source)) {
    return new LocalError(
      'cli_usage',
      `${describePath(path)} takes a file, and this is a JSON document.`,
      {
        path,
        hint: 'Save the document to a file, or send it on stdin and pass `-`.',
        cause,
      },
    );
  }

  const file = basename(source);

  return new LocalError(
    'cli_usage',
    source === '-'
      ? 'Could not read stdin.'
      : errnoCode(cause) === 'ENOENT'
        ? `The file ${file} does not exist.`
        : `Could not read the file ${file}.`,
    {
      path,
      file: source === '-' ? undefined : file,
      hint: 'Paths start from the current folder. Pass a readable UTF-8 file, or `-` for stdin.',
      cause,
    },
  );
};

/** Reads `-` from stdin or a file relative to the working directory. */
const readSourceText = Effect.fn('readSourceText')(function* (
  source: string,
  options: ReadSourceTextOptions,
) {
  return yield* Effect.tryPromise({
    try: () =>
      source === '-'
        ? options.readStdin()
        : readFile(resolve(options.workingDirectory, source), 'utf8'),
    catch: (cause) =>
      source === '-' && cause instanceof Error && cause.name === 'AbortError'
        ? new LocalError('cancelled', 'Command cancelled.', { cause })
        : unreadableSource(source, options.path, cause),
  });
});

/**
 * Parses one JSON document. The synchronous `JSON.parse` failure maps once to a LocalError
 * that never echoes the text, because the text may hold secrets.
 */
const parseJsonText = Effect.fn('parseJsonText')(function* (
  text: string,
  options: ParseJsonTextOptions,
) {
  return yield* Effect.try({
    try: () => parseWithSchemaSync(Schema.Json, JSON.parse(text)),
    catch: (cause) =>
      new LocalError('cli_usage', `${describePath(options.path)} is not valid JSON.`, {
        path: options.path,
        hint: options.hint ?? 'Provide exactly one valid JSON document.',
        cause,
      }),
  });
});

export { looksLikeJson, parseJsonText, readSourceText };
