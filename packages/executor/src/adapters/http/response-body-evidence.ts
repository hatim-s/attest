import { createHash } from 'node:crypto';
import type { RawExcerpt } from '@attest/contracts';
import { appendEvidencePrefix, createRawExcerpt } from '../../internal/raw-excerpt.js';
import { redactTransportText } from './redaction.js';

/** Collects bytes up to the cap and retains excerpt evidence from the chunk that crosses it. */
const createResponseBodyCollector = (capBytes: number, secrets: readonly string[]) => {
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  const excerpt = (text: string, cutEnd = false): RawExcerpt =>
    createRawExcerpt(redactTransportText(text, secrets, { cutEnd }));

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
        ...excerpt(Buffer.concat(prefix, prefixBytes).toString('utf8'), true),
        truncated: true,
        sha256: hash.update(chunk).digest('hex'),
      };
    }

    chunks.push(chunk);

    return undefined;
  };

  /** Joins the accepted bytes after EOF so UTF-8 decoding can cross chunk boundaries. */
  const finish = (): Buffer => Buffer.concat(chunks, bytes);

  return { append, finish, excerpt };
};

export { createResponseBodyCollector };
