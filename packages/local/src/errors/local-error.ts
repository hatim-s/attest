import { AttestError, isJsonObject, type JsonValue } from '@attest/contracts';

type LocalErrorCode =
  | 'cancelled'
  | 'cli_missing_input'
  | 'cli_usage'
  | 'cloud_auth_required'
  | 'cloud_credentials_failed'
  | 'cloud_credentials_invalid'
  | 'cloud_request_failed'
  | 'cloud_unavailable'
  | 'execution_unavailable'
  | 'init_conflict'
  | 'init_failed'
  | 'internal_error'
  | 'invalid_bundle'
  | 'invocation_failed'
  | 'metric_fixture_mismatch'
  | 'metric_infrastructure_failed'
  | 'output_exists'
  | 'output_write_failed'
  | 'project_changed'
  | 'project_invalid'
  | 'project_lock_stale'
  | 'project_locked'
  | 'project_not_found'
  | 'project_read_failed'
  | 'project_recovery_required'
  | 'project_saved_cleanup_failed'
  | 'project_transaction_failed'
  | 'registry_invalid'
  | 'registry_write_failed'
  | 'resource_not_found'
  | 'run_conflict'
  | 'run_failed'
  | 'run_not_finished'
  | 'token_scope'
  | 'trace_convert_failed'
  | 'upload_too_large';

/** A JSON pointer to one field of a command request, such as `/test/agent_id`. */
type RequestPointer = `/${string}`;

/**
 * What an error points at: a flag, an `<argument>`, or a JSON pointer into the command request. The
 * CLI turns a pointer into the flag that filled the field when the request came from flags. An id
 * or a file name goes in `details`.
 */
type CallerPath = `--${string}` | `<${string}>` | RequestPointer;

type LocalErrorOptions = ErrorOptions & {
  details?: JsonValue;
  /** The file or folder the failure is about. It reaches the caller as `details.file`. */
  file?: string;
  hint?: string;
  path?: CallerPath;
  retryable?: false;
};

const detailsWithFile = ({ details, file }: LocalErrorOptions = {}): JsonValue | undefined => {
  if (file === undefined) return details;

  return isJsonObject(details) ? { ...details, file } : { file };
};

/** Carries safe local-operation failure details without assigning CLI exit behavior. */
class LocalError extends AttestError {
  readonly code: LocalErrorCode;
  readonly details: JsonValue | undefined;
  readonly hint: string | undefined;
  readonly path: CallerPath | undefined;
  readonly retryable: false | undefined;

  constructor(code: LocalErrorCode, message: string, options?: LocalErrorOptions) {
    super(code, message, options);
    this.code = code;
    this.details = detailsWithFile(options);
    this.hint = options?.hint;
    this.path = options?.path;
    this.retryable = options?.retryable;
  }
}

export {
  LocalError,
  type CallerPath,
  type LocalErrorCode,
  type LocalErrorOptions,
  type RequestPointer,
};
