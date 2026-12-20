/** Replaces every redacted value in evidence, previews, and shown resources. */
const REDACTED = '[REDACTED]';

const SENSITIVE_FIELD_NAME =
  /(?:^|[-_])(?:authorization|cookie|password|secret|token|api[-_]?key)(?:$|[-_])/iu;

/** Normalizes camelCase, snake_case, and Unicode variants to one kebab-case form. */
const canonicalFieldName = (name: string): string =>
  name
    .normalize('NFKC')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1-$2')
    .replace(/([a-z\d])([A-Z])/gu, '$1-$2')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .toLowerCase();

/** Upper bound on memoized names. Keys come from agent output, so the memo must stay bounded. */
const FIELD_NAME_MEMO_LIMIT = 10_000;

/** Longer names are checked without memoizing, so agent-chosen keys cannot inflate the memo. */
const FIELD_NAME_MEMO_MAX_LENGTH = 256;

const sensitiveFieldNameMemo = new Map<string, boolean>();

/**
 * Decides whether a header, query, body, or argv name holds a credential. Matching whole words
 * after normalization catches `X-Api-Key` and `sessionToken` without flagging `max_tokens`.
 * Results are memoized because evidence walks check the same keys many times.
 */
const isSensitiveFieldName = (name: string): boolean => {
  const memoized = sensitiveFieldNameMemo.get(name);

  if (memoized !== undefined) return memoized;

  const sensitive = SENSITIVE_FIELD_NAME.test(canonicalFieldName(name));

  if (name.length > FIELD_NAME_MEMO_MAX_LENGTH) return sensitive;

  // Start over at the cap rather than tracking recency; a full reset keeps the bound cheap.
  if (sensitiveFieldNameMemo.size >= FIELD_NAME_MEMO_LIMIT) sensitiveFieldNameMemo.clear();
  sensitiveFieldNameMemo.set(name, sensitive);

  return sensitive;
};

export { REDACTED, isSensitiveFieldName };
