import { AgentInvocationError } from '@attest/executor/invoke';
import * as Effect from 'effect/Effect';

/**
 * Imports the executor root entry, with every transport adapter, when an agent or metric needs
 * one. Startup imports only `@attest/executor/invoke`, so a CLI agent's eval never loads a
 * network transport; the first non-CLI dispatch pays the import that startup used to. The module
 * loader caches it, so later calls reuse the loaded module. A failed import fails only the
 * invocation that needed it, with the `spawn_failed` code a sandbox that cannot start reports.
 */
const loadExecutorAdapters = Effect.tryPromise({
  try: () => import('@attest/executor'),
  catch: (cause) =>
    new AgentInvocationError(
      'spawn_failed',
      'Could not load the Attest agent transports. Reinstall Attest.',
      { cause },
    ),
});

export { loadExecutorAdapters };
