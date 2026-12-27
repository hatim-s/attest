import { parseWithSchema, stripStruct } from '@tasdiq/contracts';
import { ApiError } from '@tasdiq/api/client';
import * as Schema from 'effect/Schema';

/** The part of a project load failure that names files. The API types `details` as any JSON. */
const loadFailureSchema = stripStruct({
  diagnostics: Schema.Array(
    stripStruct({
      code: Schema.String,
      message: Schema.String,
      source: Schema.String,
      path: Schema.optional(Schema.String),
    }),
  ),
});

type FileDiagnostic = (typeof loadFailureSchema.Type)['diagnostics'][number];

/**
 * True when asking again gets the same answer: the server understood the request and refused it, as
 * for a run that does not exist. A failed connection or a server fault can pass.
 */
const isFinalError = (error: Error): boolean => error instanceof ApiError && error.status < 500;

/** What is wrong in which project file, when that is why a request failed. */
const fileDiagnostics = (error: Error): readonly FileDiagnostic[] => {
  if (!(error instanceof ApiError)) return [];
  const parsed = parseWithSchema(loadFailureSchema, error.details?.details);

  return parsed.ok ? parsed.value.diagnostics : [];
};

export { isFinalError, fileDiagnostics, type FileDiagnostic };
