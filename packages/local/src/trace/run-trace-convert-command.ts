import { tryClassify } from '@attest/contracts';
import * as Effect from 'effect/Effect';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { convertOtlpText, selectConvertedTrace, TraceConversionError } from '@attest/core';

import { errnoCode } from '../internal/errno-code.js';
import { LocalError } from '../errors/index.js';

type RunTraceConvertCommandOptions = {
  force?: boolean;
  inputPath: string;
  outputPath?: string;
  traceId?: string;
  workingDirectory: string;
};

/** Reads OTLP JSON, selects one trace, and optionally writes without clobbering. */
const runTraceConvertCommand = Effect.fn('runTraceConvertCommand')(function* (
  options: RunTraceConvertCommandOptions,
) {
  const inputPath = resolve(options.workingDirectory, options.inputPath);

  const readError = (cause: unknown) =>
    new LocalError('trace_convert_failed', `Could not read OTLP JSON from ${inputPath}.`, {
      cause,
    });

  const text = yield* Effect.tryPromise({
    try: () => readFile(inputPath, 'utf8'),
    catch: readError,
  });

  const warnings: string[] = [];
  let warningCount = 0;

  const trace = yield* tryClassify(
    () =>
      selectConvertedTrace(
        convertOtlpText(text, (message) => {
          if (warningCount < 20) warnings.push(message);
          warningCount += 1;
        }),
        options.traceId,
      ),
    (cause) =>
      cause instanceof TraceConversionError
        ? new LocalError('trace_convert_failed', cause.message, { cause })
        : undefined,
  );

  if (warningCount > 20) warnings.push(`Omitted ${warningCount - 20} more conversion warnings.`);
  const json = `${JSON.stringify(trace, null, 2)}\n`;

  if (options.outputPath === undefined)
    return { json, warnings, spanCount: trace.spans.length, traceId: trace.trace_id };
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

  return { json, outputPath, warnings, spanCount: trace.spans.length, traceId: trace.trace_id };
});

export { runTraceConvertCommand, type RunTraceConvertCommandOptions };
