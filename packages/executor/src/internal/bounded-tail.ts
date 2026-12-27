import { STDERR_CUT_START } from './stderr-cut.js';

/** Retains the newest bytes of a diagnostic stream, bounded so noisy agents cannot grow memory. */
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
   * Decodes the tail as UTF-8, or undefined when nothing was written. A cut tail starts with a
   * marker that takes the place of its oldest bytes, so the text stays within the cap.
   */
  text(): string | undefined {
    if (this.retained.length === 0) return undefined;
    let offset = this.cut ? STDERR_CUT_START.length : 0;

    // UTF-8 continuation bytes cannot begin a code point, so drop only the split prefix.
    while (offset < this.retained.length && (this.retained[offset]! & 0xc0) === 0x80) offset += 1;

    return `${this.cut ? STDERR_CUT_START : ''}${this.retained.subarray(offset).toString('utf8')}`;
  }
}

export { BoundedTail };
