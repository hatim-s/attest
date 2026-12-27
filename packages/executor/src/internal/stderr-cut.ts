/**
 * Marks an excerpt that kept the newest stderr and lost what came before. Readers see that output
 * is missing, and redaction uses the marker to find an edge that may hold part of a secret.
 */
const STDERR_CUT_START = '[stderr truncated]\n';

/** Marks an excerpt that kept the first stderr bytes and lost the rest. */
const STDERR_CUT_END = '\n[stderr truncated]';

export { STDERR_CUT_END, STDERR_CUT_START };
