import { open } from 'node:fs/promises';
import * as Effect from 'effect/Effect';

import { anchoredCall, withAnchoredDescriptor } from './open-anchored.js';

/** Joins fsync before closing, including directory fsync required for durable entry changes. */
const syncPath = Effect.fn('syncPath')((path: string) =>
  withAnchoredDescriptor(
    path,
    anchoredCall('open', path, () => open(path, 'r')).pipe(
      Effect.map((handle) => ({ handle, path })),
    ),
    ({ handle }) => anchoredCall('fsync', path, () => handle.sync()),
  ),
);

export { syncPath };
