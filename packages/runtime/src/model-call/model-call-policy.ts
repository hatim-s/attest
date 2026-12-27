const MAXIMUM_STRUCTURED_OUTPUT_ATTEMPTS = 2;

/** Records the generation policy shared by cache keys and persisted model calls. */
const MODEL_REQUEST_PARAMS = {
  stream: false,
  structuredOutput: true,
  maximumAttempts: MAXIMUM_STRUCTURED_OUTPUT_ATTEMPTS,
} as const;

type ModelCallOptions = { signal?: AbortSignal; timeoutMs?: number };

export { MAXIMUM_STRUCTURED_OUTPUT_ATTEMPTS, MODEL_REQUEST_PARAMS, type ModelCallOptions };
