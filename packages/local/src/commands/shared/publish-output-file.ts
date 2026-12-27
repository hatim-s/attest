import * as Effect from 'effect/Effect';
import { randomUUID } from 'node:crypto';
import { link, open, rename, unlink } from 'node:fs/promises';

import { LocalError } from '../../errors/index.js';
import { errnoCode } from '../../internal/errno-code.js';
import { finishWithRelease } from '../../internal/lifecycle-cause.js';

type PublishOutputFileOptions = {
  contents: string;
  /** Replaces an existing file; without it an existing file is an error. */
  force?: boolean;
  /** What the file is, as the error names it: `report` or `JUnit`. */
  label: string;
  /** Checked by one of the resolvers in `output-path.ts`. */
  outputPath: string;
};

/**
 * Writes one file that a command was asked for. The bytes go to a temporary sibling first, so a
 * failed write never leaves half a file and never follows a symlink.
 */
const publishOutputFile = Effect.fn('publishOutputFile')(function* ({
  contents,
  force,
  label,
  outputPath,
}: PublishOutputFileOptions) {
  const temporaryPath = `${outputPath}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  const outputError = (cause: unknown) =>
    errnoCode(cause) === 'EEXIST'
      ? new LocalError(
          'output_exists',
          `The ${label} file ${outputPath} already exists; pass --force to replace it.`,
          { cause },
        )
      : new LocalError(
          'output_write_failed',
          `Could not write the ${label} file to ${outputPath}.`,
          { cause },
        );

  const call = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({ try: operation, catch: outputError });

  const primary = yield* Effect.exit(
    Effect.gen(function* () {
      const opened = yield* call(() => open(temporaryPath, 'wx', 0o600));
      handle = opened;
      yield* call(() => opened.writeFile(contents, 'utf8'));
      yield* call(() => opened.sync());
      yield* call(() => opened.close());
      handle = undefined;

      // A link fails when the name is taken, so no other writer can lose a file to this one.
      if (force === true) yield* call(() => rename(temporaryPath, outputPath));
      else yield* call(() => link(temporaryPath, outputPath));
    }),
  );

  const closed = yield* Effect.exit(
    handle === undefined ? Effect.void : call(() => handle!.close()),
  );

  const removed = yield* Effect.exit(
    call(() => unlink(temporaryPath)).pipe(
      Effect.catch((error) =>
        errnoCode(error.cause) === 'ENOENT' ? Effect.void : Effect.fail(error),
      ),
    ),
  );

  return yield* finishWithRelease(primary, [closed, removed]);
}, Effect.uninterruptible);

export { publishOutputFile };
