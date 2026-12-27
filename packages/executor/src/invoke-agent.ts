import { parseWithSchemaEffect } from '@attest/contracts';
import type { AgentRequest, SchemaDecodeError } from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { NATIVE_CLI_JSON_HINT } from './internal/cli-mapping.js';
import { invokeCliAgent } from './cli-invoker.js';
import { AgentInvocationError } from './errors.js';
import type { invokeHttpAgent } from './http-invoker.js';
import { invokeWithRetries, retryBudgetSchema } from './internal/invocation-retry.js';
import type { InvocationResult, InvokeAgentOptions, NativeAgentTarget } from './types.js';

type InvocationFailure =
  | SchemaDecodeError
  | Effect.Error<ReturnType<typeof invokeCliAgent>>
  | Effect.Error<ReturnType<typeof invokeHttpAgent>>;

/**
 * Imports the HTTP invoker for an HTTP target, so a CLI agent never loads the HTTP stack. The
 * module loader caches the import. A failed import fails the invocation with the `spawn_failed`
 * code a sandbox that cannot start reports.
 */
const loadHttpInvoker = Effect.tryPromise({
  try: () => import('./http-invoker.js'),
  catch: (cause) =>
    new AgentInvocationError(
      'spawn_failed',
      'Could not load the HTTP agent transport. Reinstall Attest.',
      { cause },
    ),
});

/**
 * Dispatches one target and retains every validated retry attempt for deterministic recording.
 * The HTTP invoker loads only for an HTTP target, before the first attempt, so a CLI agent never
 * loads the HTTP stack and a failed load ends the invocation once instead of on every retry.
 */
const invokeAgent = Effect.fn('invokeAgent')(function* (
  target: NativeAgentTarget,
  request: AgentRequest,
  options: InvokeAgentOptions,
): Effect.fn.Return<InvocationResult, InvocationFailure> {
  const { retries } = yield* parseWithSchemaEffect(retryBudgetSchema, options);

  if (target.type === 'cli') {
    return yield* invokeWithRetries(
      () => invokeCliAgent(target, request, options),
      retries,
      target.mapping === undefined ? NATIVE_CLI_JSON_HINT : undefined,
    );
  }

  const { invokeHttpAgent } = yield* loadHttpInvoker;

  return yield* invokeWithRetries(
    () => invokeHttpAgent(target, request, options),
    retries,
    '. This endpoint does not speak the Attest envelope. For an existing API use attest agent import --type curl or --stream-format.',
  );
});

export { invokeAgent };
