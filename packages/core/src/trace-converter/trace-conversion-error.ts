import { TasdiqError } from '@tasdiq/contracts';

type TraceConversionErrorCode = 'invalid_otlp_json' | 'trace_not_found' | 'ambiguous_trace_export';

/** Identifies malformed or ambiguous trace conversion inputs at the CLI boundary. */
class TraceConversionError extends TasdiqError {
  declare readonly code: TraceConversionErrorCode;

  constructor(code: TraceConversionErrorCode, message: string, options?: ErrorOptions) {
    super(code, message, options);
  }
}

export { TraceConversionError, type TraceConversionErrorCode };
