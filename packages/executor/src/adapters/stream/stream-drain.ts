/** How much of a finished response may still be read to keep its connection reusable. */
const STREAM_DRAIN_MS = 25;

const STREAM_DRAIN_BYTES = 64 * 1024;

/** Consecutive unfinished drains after which an origin is no longer drained. */
const DRAIN_MISS_LIMIT = 2;

/**
 * Origins come from authored agent config, so a run sees very few. The cap only keeps the memo
 * finite in a long-lived host.
 */
const DRAIN_MEMO_CAP = 256;

/** Consecutive misses per origin. An origin with none has no entry. */
const misses = new Map<string, number>();

/**
 * Remembers, for the life of the process, which origins keep a body open after their final event,
 * so that waiting for it costs a few cases instead of every case.
 */
const streamDrainMemo = {
  /** Whether a response from this origin is still worth waiting for. */
  allows: (origin: string): boolean => (misses.get(origin) ?? 0) < DRAIN_MISS_LIMIT,

  /** Records whether one drain saw the body end within its bounds. */
  record: (origin: string, ended: boolean): void => {
    // A stopped origin stays stopped, so a drain that was already in flight cannot restart it.
    if (!streamDrainMemo.allows(origin)) return;

    if (ended) {
      misses.delete(origin);

      return;
    }

    const count = misses.get(origin) ?? 0;

    if (count === 0 && misses.size >= DRAIN_MEMO_CAP) {
      // A Map iterates in insertion order, so the first key is the oldest.
      const [oldest] = misses.keys();

      if (oldest !== undefined) misses.delete(oldest);
    }

    misses.set(origin, count + 1);
  },
};

export { STREAM_DRAIN_BYTES, STREAM_DRAIN_MS, streamDrainMemo };
