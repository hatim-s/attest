import { CUT_MARKER_BYTES, decodeHead, type CutText } from './cut-text.js';

/** A UTF-8 character has at most three bytes after its first one. */
const MAXIMUM_CONTINUATION_BYTES = 3;

/** Keeps the first bytes of a diagnostic stream, up to a cap on the bytes received. */
class BoundedHead {
  private readonly chunks: Uint8Array[] = [];
  private retainedBytes = 0;
  private cut = false;

  constructor(private readonly capBytes: number) {}

  append(chunk: Uint8Array): void {
    const kept = chunk.subarray(0, this.capBytes - this.retainedBytes);
    this.cut ||= kept.byteLength < chunk.byteLength;

    if (kept.byteLength === 0) return;
    this.chunks.push(kept);
    this.retainedBytes += kept.byteLength;
  }

  /** Returns the text kept so far, or undefined when nothing was written. */
  read(): CutText | undefined {
    if (this.retainedBytes === 0) return undefined;
    const bytes = Buffer.concat(this.chunks, this.retainedBytes);

    return this.cut
      ? { text: decodeHead(bytes), cut: 'end' }
      : { text: bytes.toString('utf8'), cut: undefined };
  }
}

/** Keeps the newest bytes of a diagnostic stream, bounded so noisy agents cannot grow memory. */
class BoundedTail {
  private retained: Buffer = Buffer.alloc(0);
  private cut = false;

  constructor(private readonly capBytes: number) {}

  append(chunk: Buffer): void {
    const combined = Buffer.concat([this.retained, chunk]);
    this.cut ||= combined.length > this.capBytes;
    this.retained = combined.subarray(Math.max(0, combined.length - this.capBytes));
  }

  /**
   * Returns the newest text, or undefined when nothing was written. A cut tail gives up its oldest
   * bytes for the marker a reader sees, so the marked text stays within the cap.
   */
  read(): CutText | undefined {
    if (this.retained.length === 0) return undefined;

    if (!this.cut) return { text: this.retained.toString('utf8'), cut: undefined };
    const start = Math.min(CUT_MARKER_BYTES, this.retained.length);
    let offset = start;

    // Continuation bytes cannot begin a character, so drop the rest of the one the cut split.
    while (
      offset < start + MAXIMUM_CONTINUATION_BYTES &&
      ((this.retained[offset] ?? 0) & 0xc0) === 0x80
    )
      offset += 1;

    return { text: this.retained.subarray(offset).toString('utf8'), cut: 'start' };
  }
}

export { BoundedHead, BoundedTail };
