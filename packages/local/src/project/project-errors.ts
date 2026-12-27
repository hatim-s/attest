import { LocalError, type LocalErrorCode } from '../errors/index.js';

type ProjectDiagnosticCode =
  | 'content_hash_mismatch'
  | 'json_invalid'
  | 'path_unsafe'
  | 'source_missing'
  | 'source_unreadable'
  | 'schema_invalid';

type ProjectDiagnostic = {
  code: ProjectDiagnosticCode;
  message: string;
  path?: string;
  source: string;
};

type ProjectLoadErrorOptions = ErrorOptions & {
  hint?: string;
  path?: string;
};

/** Carries every safe, source-addressed failure found while reading one project. */
class ProjectLoadError extends LocalError {
  readonly diagnostics: readonly ProjectDiagnostic[];

  constructor(
    code: Extract<LocalErrorCode, 'project_invalid' | 'project_not_found' | 'project_read_failed'>,
    summary: string,
    diagnostics: readonly ProjectDiagnostic[],
    options?: ProjectLoadErrorOptions,
  ) {
    // One stable order for the message, the structured details, and this.diagnostics.
    const sorted = [...diagnostics].sort((left, right) =>
      [left.source, left.path ?? '', left.code, left.message]
        .join('\0')
        .localeCompare([right.source, right.path ?? '', right.code, right.message].join('\0')),
    );

    const safeDiagnostics = sorted.map(
      ({ code: diagnosticCode, message, path, source }): ProjectDiagnostic => {
        const assembledFields: ProjectDiagnostic = {
          code: diagnosticCode,
          message,
          source,
        };

        if (!(path === undefined)) {
          assembledFields.path = path;
        }

        return assembledFields;
      },
    );

    super(code, summary, {
      cause: options?.cause,
      hint: options?.hint,
      path: options?.path,
      details: { diagnostics: safeDiagnostics },
    });
    this.diagnostics = sorted;
  }
}

export { ProjectLoadError, type ProjectDiagnostic };
