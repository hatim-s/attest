import type { CliIo } from './command-context.js';

/**
 * Owns stdout writes, including writes whose stream error arrives after their callback. `close`
 * waits for them and reports whether the reader got everything.
 */
const createCommandOutput = (onFailure: () => void) => {
  const stream = process.stdout;
  const pending = new Set<Promise<void>>();
  let failed = false;

  const markFailed = () => {
    if (failed) return;

    failed = true;
    onFailure();
  };

  stream.on('error', markFailed);

  const write = (message: string): Promise<void> => {
    if (stream.destroyed) markFailed();

    if (failed) return Promise.resolve();

    const written = new Promise<void>((settle) => {
      try {
        stream.write(`${message}\n`, (error) => {
          if (error) markFailed();
          settle();
        });
      } catch {
        markFailed();
        settle();
      }
    });

    pending.add(written);
    void written.then(() => pending.delete(written));

    return written;
  };

  const io: CliIo = {
    error: (message) => console.error(message),
    output: (message) => {
      void write(message);
    },
    progress: write,
  };

  const close = async (): Promise<{ delivered: boolean }> => {
    await Promise.all(pending);
    await new Promise<void>((resolve) => setImmediate(resolve));
    stream.off('error', markFailed);

    return { delivered: !failed };
  };

  return { io, close };
};

export { createCommandOutput };
