import type { JsonValue } from '@tasdiq/contracts';

/** Replaces values that must not reach a model provider. The caller knows which ones. */
type RedactPromptValue = (value: JsonValue) => JsonValue;

/**
 * Redacts a finished prompt document just before it is rendered. It walks whatever fields the
 * document has, so a field added later is covered without a change here. The document's own field
 * names stay, because Tasdiq chose them and a bound value such as `input` can match one.
 */
const redactPromptDocument = <
  Document extends { [Field in keyof Document]: JsonValue | undefined },
>(
  document: Document,
  redact: RedactPromptValue | undefined,
): Document => {
  if (redact === undefined) return document;
  const redacted = { ...document };

  for (const field in document) {
    const value = document[field];

    if (value === undefined) continue;
    // SAFETY: Redaction swaps strings and numbers for text and keeps the structure around them.
    redacted[field] = redact(value) as typeof value;
  }

  return redacted;
};

export { redactPromptDocument, type RedactPromptValue };
