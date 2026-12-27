import { createHash } from 'node:crypto';
import type { RawExcerpt } from '@attest/contracts';
import { decodeHead } from '../../internal/cut-text.js';
import { appendEvidencePrefix, createRawExcerpt } from '../../internal/raw-excerpt.js';
import { redactCutText } from '../../internal/redaction.js';

/** Collects bytes up to the cap and retains excerpt evidence from the chunk that crosses it. */
const createResponseBodyCollector = (capBytes: number, secrets: readonly string[]) => {
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  const excerpt = (text: string, cut?: 'end'): RawExcerpt =>
    createRawExcerpt(redactCutText({ text, cut }, secrets).text);

  /** Returns truncated evidence once the response crosses its cap. */
  const append = (chunk: Uint8Array): RawExcerpt | undefined => {
    bytes += chunk.byteLength;

    if (bytes > capBytes) {
      // Hash each observed chunk directly so the crossing chunk never needs a second buffer.
      const hash = createHash('sha256');
      const prefix: Uint8Array[] = [];
      let prefixBytes = 0;

      for (const accepted of chunks) {
        hash.update(accepted);
        prefixBytes = appendEvidencePrefix(prefix, prefixBytes, accepted);
      }

      prefixBytes = appendEvidencePrefix(prefix, prefixBytes, chunk);

      return {
        ...excerpt(decodeHead(Buffer.concat(prefix, prefixBytes)), 'end'),
        truncated: true,
        sha256: hash.update(chunk).digest('hex'),
      };
    }

    chunks.push(chunk);

    return undefined;
  };

  /** Joins the accepted bytes after EOF so UTF-8 decoding can cross chunk boundaries. */
  const finish = (): Buffer => Buffer.concat(chunks, bytes);

  /** Returns evidence of a body that was abandoned before its end, which can split a secret too. */
  const interrupted = (): RawExcerpt => ({
    ...excerpt(decodeHead(finish()), 'end'),
    truncated: true,
  });

  return { append, finish, excerpt, interrupted };
};

export { createResponseBodyCollector };
