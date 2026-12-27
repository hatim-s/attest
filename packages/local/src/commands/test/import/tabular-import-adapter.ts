import { withCommandCleanup } from '../../shared/command-cleanup.js';
import * as Effect from 'effect/Effect';
import { createReadStream } from 'node:fs';
import { basename, extname, resolve } from 'node:path';

import {
  tryOwned,
  type CaseImportOptions,
  type DatasetImportMapping,
  type ImportFormat,
  type TestCase,
} from '@attest/contracts';
import {
  DEFAULT_IMPORT_LIMITS,
  discoverCsvHeaders,
  importTabularCases,
  matchCsvHeaders,
  suggestCsvMappings,
  TabularImportError,
  type ImportDiagnostic,
} from '@attest/core';

import { LocalError, type CallerPath } from '../../../errors/index.js';
import { errnoCode } from '../../../internal/errno-code.js';

/** The request fields that name the source and hold the import options. */
type ImportRequestPaths = { options: `/${string}`; source: CallerPath };

const IMPORT_REQUEST_PATHS: ImportRequestPaths = { options: '/import', source: '/source' };

type ImportCommandAdapterOptions = {
  collisionContexts?: Parameters<typeof importTabularCases>[0]['collisionContexts'];
  existingCases?: readonly TestCase[];
  importOptions: CaseImportOptions;
  preparedSource?: Uint8Array;
  readImportStdin: () => AsyncIterable<string | Uint8Array>;
  requestPaths?: ImportRequestPaths;
  source: string;
  workingDirectory: string;
};

/**
 * Collects an import stream and stops reading as soon as it passes the byte limit, so an
 * oversized file or stdin pipe is never fully buffered.
 */
const collectBoundedImportSource = Effect.fn('collectBoundedImportSource')(function* (
  chunks: AsyncIterable<string | Uint8Array>,
  maxBytes = DEFAULT_IMPORT_LIMITS.maxBytes,
) {
  const collected: Uint8Array[] = [];
  let byteLength = 0;

  const iterator = chunks[Symbol.asyncIterator]();

  return yield* withCommandCleanup(
    Effect.gen(function* () {
      for (;;) {
        const next = yield* Effect.tryPromise({
          try: () => iterator.next(),
          catch: (cause) =>
            new LocalError('cli_usage', 'Could not read the case file.', {
              path: '/source',
              cause,
            }),
        });

        if (next.done) break;
        const chunk = next.value;
        const bytes = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(chunk);
        byteLength += bytes.byteLength;

        if (byteLength > maxBytes) {
          return yield* new TabularImportError('Import source validation failed.', [
            {
              code: 'import_size_limit',
              destination_path: '',
              hint: 'Split the source into smaller explicit imports.',
              message: `Import source exceeds the ${maxBytes}-byte limit.`,
              source_field: '<record>',
            },
          ]);
        }

        collected.push(bytes);
      }

      const source = new Uint8Array(byteLength);
      let offset = 0;

      for (const chunk of collected) {
        source.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return source;
    }),
    [
      Effect.tryPromise({
        try: () => Promise.resolve(iterator.return?.()),
        catch: (cause) =>
          new LocalError('cli_usage', 'Could not read the case file.', {
            path: '/source',
            cause,
          }),
      }).pipe(
        Effect.interruptible,
        Effect.timeoutOption('1 second'),
        Effect.flatMap((result) =>
          result._tag === 'None'
            ? Effect.fail(
                new LocalError('cli_usage', 'Import reader cleanup timed out.', {
                  path: '/source',
                }),
              )
            : Effect.void,
        ),
      ),
    ],
  );
});

const inferImportFormat = Effect.fn('inferImportFormat')(function* (
  source: string,
  explicit?: ImportFormat,
  { options }: ImportRequestPaths = IMPORT_REQUEST_PATHS,
) {
  if (explicit !== undefined) return explicit;

  if (source === '-') {
    return yield* new LocalError('cli_missing_input', 'Stdin imports require an explicit format.', {
      path: `${options}/format`,
      hint: 'Pass --format csv|json|jsonl.',
    });
  }

  const extension = extname(source).toLowerCase();

  if (extension === '.csv') return 'csv';

  if (extension === '.json') return 'json';

  if (extension === '.jsonl') return 'jsonl';

  return yield* new LocalError('cli_usage', 'Could not infer the case import format.', {
    path: `${options}/format`,
    hint: 'Use a .csv/.json/.jsonl source or pass --format csv|json|jsonl.',
  });
});

/** Rejects an option that the format cannot use, before the source is read. */
const assertFormatOptions = Effect.fn('assertFormatOptions')(function* (
  format: ImportFormat,
  { parse_json: parseJson, records_pointer: recordsPointer }: CaseImportOptions,
  { options }: ImportRequestPaths = IMPORT_REQUEST_PATHS,
) {
  if (parseJson !== undefined && parseJson.length > 0 && format !== 'csv') {
    return yield* new LocalError(
      'cli_usage',
      `Only CSV columns can be parsed as JSON, and this source is ${format.toUpperCase()}.`,
      {
        path: `${options}/parse_json`,
        hint: 'Leave the option out. JSON and JSONL values already have their types.',
      },
    );
  }

  if (recordsPointer !== undefined && format !== 'json') {
    return yield* new LocalError(
      'cli_usage',
      `A records pointer finds the cases inside a JSON document, and this source is ${format.toUpperCase()}.`,
      { path: `${options}/records_pointer`, hint: 'Leave the option out, or import a JSON file.' },
    );
  }
});

/** Names a source by its file name: errors never carry the folders above it. */
const sourceLabel = (source: string): string => (source === '-' ? 'stdin' : basename(source));

/** Points at the source field, and at the file when the source is one. */
const sourceLocation = (source: string, path: CallerPath) =>
  source === '-' ? { path } : { file: basename(source), path };

const unreadableSource = (source: string, path: CallerPath, cause: LocalError): LocalError => {
  const label = sourceLabel(source);
  const missing = errnoCode(cause.cause) === 'ENOENT';

  return new LocalError(
    'cli_usage',
    missing ? `The file ${label} does not exist.` : `Could not read ${label}.`,
    {
      ...sourceLocation(source, path),
      hint: missing
        ? 'Paths start from the current folder. Pass a CSV, JSON or JSONL file, or `-` for stdin.'
        : 'Pass a readable UTF-8 CSV, JSON or JSONL file, or `-` for stdin.',
      cause,
    },
  );
};

/** Shows where a value comes from and, when it differs, the case field it was meant for. */
const fieldLabel = ({ destination_path: target, source_field: source }: ImportDiagnostic) =>
  target === '' || target === source ? source : `${source} to ${target}`;

/** Lists every problem with its place, so one read of the error is enough to repair the file. */
const toCliImportError =
  (source: string, path: CallerPath) =>
  (error: TabularImportError): LocalError => {
    const problems = error.diagnostics.map((entry) => {
      const line = entry.line === undefined ? entry.row : entry.line;
      const unit = entry.line === undefined ? 'row' : 'line';

      const place = [
        ...(line === undefined ? [] : [`${unit} ${line}`]),
        // Placeholders such as `<record>` name no field the author wrote.
        ...(entry.source_field.startsWith('<') ? [] : [fieldLabel(entry)]),
      ].join(', ');

      return `${place === '' ? '' : `${place}: `}${entry.message.replace(/\.?$/u, '.')} ${entry.hint}`;
    });

    return new LocalError(
      'project_invalid',
      `Could not import ${sourceLabel(source)}. Nothing was written.`,
      {
        ...sourceLocation(source, path),
        hint: `Fix ${problems.length === 1 ? 'this' : 'these'} and run the import again.\n${problems.join('\n')}`,
        details: { diagnostics: error.diagnostics.map((entry) => ({ ...entry })) },
        cause: error,
      },
    );
  };

/** Reads import bytes without retaining or reporting an absolute private source path. */
const readImportSource = Effect.fn('readImportSource')(function* (
  source: string,
  workingDirectory: string,
  readImportStdin: () => AsyncIterable<string | Uint8Array>,
  path: CallerPath,
) {
  const chunks =
    source === '-' ? readImportStdin() : createReadStream(resolve(workingDirectory, source));

  return yield* collectBoundedImportSource(chunks).pipe(
    Effect.mapError((cause) =>
      cause instanceof TabularImportError
        ? toCliImportError(source, path)(cause)
        : unreadableSource(source, path, cause),
    ),
  );
});

type PreparedImportSource = {
  csvHeaders: string[];
  format: ImportFormat;
  source: Uint8Array;
  /** Mappings worth asking about: empty when the headers already match or resemble nothing. */
  suggestedMappings: DatasetImportMapping[];
};

/** Reads one bounded source once so a guided preview and its confirmed write use identical bytes. */
const prepareImportSource = Effect.fn('prepareImportSource')(function* (
  source: string,
  workingDirectory: string,
  readImportStdin: () => AsyncIterable<string | Uint8Array>,
  importOptions: CaseImportOptions,
) {
  const format = yield* inferImportFormat(source, importOptions.format);
  yield* assertFormatOptions(format, importOptions);

  const { source: path } = IMPORT_REQUEST_PATHS;

  const boundedSource = yield* readImportSource(source, workingDirectory, readImportStdin, path);

  const csvHeaders =
    format === 'csv'
      ? yield* tryOwned(
          TabularImportError,
          () => discoverCsvHeaders(boundedSource),
          toCliImportError(source, path),
        )
      : [];

  return {
    csvHeaders,
    format,
    source: boundedSource,
    suggestedMappings: matchCsvHeaders(csvHeaders).length > 0 ? [] : suggestCsvMappings(csvHeaders),
  } satisfies PreparedImportSource;
});

/** Adapts a CLI request to the reusable all-in-memory import engine. */
const runTabularImportAdapter = Effect.fn('runTabularImportAdapter')(function* (
  options: ImportCommandAdapterOptions,
) {
  const { requestPaths = IMPORT_REQUEST_PATHS } = options;

  const format = yield* inferImportFormat(
    options.source,
    options.importOptions.format,
    requestPaths,
  );

  yield* assertFormatOptions(format, options.importOptions, requestPaths);

  const source =
    options.preparedSource ??
    (yield* readImportSource(
      options.source,
      options.workingDirectory,
      options.readImportStdin,
      requestPaths.source,
    ));

  return yield* tryOwned(
    TabularImportError,
    () =>
      importTabularCases({
        collisionContexts: options.collisionContexts,
        dedupe: options.importOptions.dedupe,
        existingCases: options.existingCases,
        format,
        keySource: options.importOptions.key,
        mappings: options.importOptions.mapping,
        onConflict: options.importOptions.on_conflict,
        parseJsonSources: options.importOptions.parse_json,
        recordsPointer: options.importOptions.records_pointer,
        source,
      }),
    toCliImportError(options.source, requestPaths.source),
  );
});

export {
  collectBoundedImportSource,
  inferImportFormat,
  prepareImportSource,
  runTabularImportAdapter,
  type ImportCommandAdapterOptions,
  type PreparedImportSource,
};
