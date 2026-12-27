import { AttestError, tryClassify } from '@attest/contracts';
import * as Effect from 'effect/Effect';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { convertOtlpJson, selectConvertedTrace } from '@attest/core';

import { errnoCode } from '../internal/errno-code.js';
import { LocalError } from '../errors/index.js';

type RunTraceConvertCommandOptions = {
  force?: boolean;
  inputPath: string;
  outputPath?: string;
  traceId?: string;
  workingDirectory: string;
};

const EXPORT_HINT =
  'Pass one OTLP/HTTP JSON export, an object with `resourceSpans`. JSONL and protobuf do not work.';

/** Keeps the hint one short line for an export with many traces. */
const LISTED_TRACE_LIMIT = 5;

/** Reads OTLP JSON, selects one trace, and optionally writes without clobbering. */
const runTraceConvertCommand = Effect.fn('runTraceConvertCommand')(function* (
  options: RunTraceConvertCommandOptions,
) {
  const inputPath = resolve(options.workingDirectory, options.inputPath);

  const convertError = (message: string, hint: string, cause?: unknown) =>
    new LocalError('trace_convert_failed', message, { path: options.inputPath, hint, cause });

  const text = yield* Effect.tryPromise({
    try: () => readFile(inputPath, 'utf8'),
    catch: (cause) =>
      convertError(`Could not read ${inputPath}.`, 'Check that the file exists.', cause),
  });

  // The converter throws AttestErrors with a safe message; any other throw is a defect.
  const traces = yield* tryClassify(
    () => convertOtlpJson(JSON.parse(text)),
    (cause) => {
      if (cause instanceof AttestError) return convertError(cause.message, EXPORT_HINT, cause);

      return cause instanceof SyntaxError
        ? convertError(`${options.inputPath} is not one JSON document.`, EXPORT_HINT, cause)
        : undefined;
    },
  );

  const traceIds = traces.map(({ trace_id }) => trace_id);

  if (traces.length === 0)
    return yield* convertError(`${options.inputPath} contains no spans.`, EXPORT_HINT);

  const trace = yield* tryClassify(
    () => selectConvertedTrace(traces, options.traceId),
    (cause) =>
      cause instanceof AttestError
        ? convertError(
            cause.message,
            `Pass --trace-id with one of: ${traceIds.slice(0, LISTED_TRACE_LIMIT).join(', ')}.`,
            cause,
          )
        : undefined,
  );

  const json = `${JSON.stringify(trace, null, 2)}\n`;

  if (options.outputPath === undefined) return { json, trace };
  const outputPath = resolve(options.workingDirectory, options.outputPath);

  const outputError = (cause: unknown) =>
    errnoCode(cause) === 'EEXIST'
      ? new LocalError(
          'output_exists',
          `Trace output already exists at ${outputPath}; pass --force to replace it.`,
          { cause },
        )
      : new LocalError('output_write_failed', `Could not write converted trace to ${outputPath}.`, {
          cause,
        });

  yield* Effect.tryPromise({
    try: () => mkdir(dirname(outputPath), { recursive: true }),
    catch: outputError,
  });
  yield* Effect.tryPromise({
    try: () =>
      writeFile(outputPath, json, { encoding: 'utf8', flag: options.force === true ? 'w' : 'wx' }),
    catch: outputError,
  });

  return { json, outputPath, trace };
});

export { runTraceConvertCommand, type RunTraceConvertCommandOptions };
