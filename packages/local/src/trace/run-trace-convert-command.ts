import { tryClassify, type CliWarning } from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { convertOtlpText, selectConvertedTrace, TraceConversionError } from '@tasdiq/core';

import { resolveTypedOutputPath } from '../commands/shared/output-path.js';
import { publishOutputFile } from '../commands/shared/publish-output-file.js';
import { LocalError } from '../errors/index.js';

type RunTraceConvertCommandOptions = {
  force?: boolean;
  inputPath: string;
  outputPath?: string;
  traceId?: string;
  workingDirectory: string;
};

const EXPORT_HINT =
  'Pass OTLP/HTTP JSON, an object with `resourceSpans`, or a file with one such object per line. Protobuf does not work.';

/** Keeps the hint one short line for an export with many traces. */
const LISTED_TRACE_LIMIT = 5;

/** A large export can skip the same attribute on every span. */
const LISTED_WARNING_LIMIT = 20;

/** Reads OTLP JSON, selects one trace, and optionally writes without clobbering. */
const runTraceConvertCommand = Effect.fn('runTraceConvertCommand')(function* (
  options: RunTraceConvertCommandOptions,
) {
  const inputPath = resolve(options.workingDirectory, options.inputPath);

  const convertError = (message: string, hint: string, cause?: unknown) =>
    new LocalError('trace_convert_failed', message, {
      path: '<input>',
      file: options.inputPath,
      hint,
      cause,
    });

  const text = yield* Effect.tryPromise({
    try: () => readFile(inputPath, 'utf8'),
    catch: (cause) =>
      convertError(`Could not read ${inputPath}.`, 'Check that the file exists.', cause),
  });

  const warnings: CliWarning[] = [];
  let omitted = 0;

  const warn = (message: string): void => {
    if (warnings.length < LISTED_WARNING_LIMIT)
      warnings.push({ code: 'trace_attributes_skipped', message });
    else omitted += 1;
  };

  // The converter throws its own class with a safe message; any other throw is a defect.
  const traces = yield* tryClassify(
    () => convertOtlpText(text, warn),
    (cause) =>
      cause instanceof TraceConversionError
        ? convertError(cause.message, EXPORT_HINT, cause)
        : undefined,
  );

  if (traces.length === 0)
    return yield* convertError(`${options.inputPath} contains no spans.`, EXPORT_HINT);

  const traceIds = traces.map(({ trace_id }) => trace_id);

  const trace = yield* tryClassify(
    () => selectConvertedTrace(traces, options.traceId),
    (cause) =>
      cause instanceof TraceConversionError
        ? convertError(
            cause.message,
            `Pass --trace-id with one of: ${traceIds.slice(0, LISTED_TRACE_LIMIT).join(', ')}.`,
            cause,
          )
        : undefined,
  );

  if (omitted > 0)
    warnings.push({
      code: 'trace_warnings_omitted',
      message: `Omitted ${omitted} more conversion warnings.`,
      details: { omitted_warnings: omitted },
    });

  const json = `${JSON.stringify(trace, null, 2)}\n`;

  if (options.outputPath === undefined) return { json, trace, warnings };

  const file = {
    label: 'trace',
    source: '--output-file',
    input: { path: inputPath, kind: 'trace input' },
  } as const;

  const outputPath = yield* resolveTypedOutputPath(
    options.workingDirectory,
    options.outputPath,
    file,
  );

  yield* publishOutputFile({
    contents: json,
    force: options.force,
    ...file,
    outputPath,
  });

  return { json, outputPath, trace, warnings };
});

export { runTraceConvertCommand, type RunTraceConvertCommandOptions };
