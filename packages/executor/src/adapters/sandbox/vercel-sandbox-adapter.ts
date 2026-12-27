import {
  foreign,
  withRelease,
  ownOperation,
  EnvironmentCleanupError,
} from '../../isolation/operation.js';
import { parseWithSchemaSync, tryOwned } from '@tasdiq/contracts';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import {
  decodeCliStdout,
  materializeCli,
  NATIVE_CLI_JSON_HINT,
  parseCliOutput,
} from '../../internal/cli-mapping.js';
import type { AgentRequest, VercelSandbox } from '@tasdiq/contracts';

import { AgentInvocationError, abortedError } from '../../errors.js';
import { startTimer } from '../../internal/elapsed.js';
import { createFailedAttempt } from '../../internal/failed-attempt.js';
import { keepCompletedReply } from '../../internal/transport-cleanup-warning.js';
import { redactCutText } from '../../internal/redaction.js';
import { createRawExcerpt } from '../../internal/raw-excerpt.js';
import { invokeWithRetries, retryBudgetSchema } from '../../internal/invocation-retry.js';
import type { InvocationAttempt, InvocationDiagnostics, InvocationResult } from '../../types.js';
import { BoundedOutputWritable, BoundedTailWritable } from './bounded-writable.js';
import { createCaseSandbox, stopCaseSandbox } from './case-sandbox.js';
import { resolveVercelSandboxCredentials } from './credentials.js';
import {
  isSandboxAttemptCleanupError,
  SandboxAttemptCleanupError,
} from './sandbox-attempt-cleanup-error.js';
import { SANDBOX_WORKSPACE } from './sandbox-paths.js';
import { loadExplicitUploads, publishTerminalArtifacts } from './sandbox-transfer.js';
import type {
  VercelSandboxCaseOptions,
  VercelSandboxInvocation,
  VercelSandboxSdk,
} from './types.js';

const INTERNAL_ROOT = '/vercel/sandbox/.tasdiq';

const REQUEST_PATH = `${INTERNAL_ROOT}/request.json`;

const STDIN_WRAPPER = 'exec "$@" < "$0"';

/** Keeps release diagnostics on a primary defect or interruption without replacing it. */
class SandboxAttemptCleanupDiagnostics extends Context.Service<
  SandboxAttemptCleanupDiagnostics,
  { cause: Cause.Cause<never> }
>()('tasdiq/SandboxAttemptCleanupDiagnostics') {}

/** Runs one command attempt inside an already prepared case-scoped sandbox. */
const invokeSandboxAttempt = Effect.fn('invokeSandboxAttempt')(function* (
  sdk: VercelSandboxSdk,
  invocation: VercelSandboxInvocation,
  request: AgentRequest,
  signal: AbortSignal | undefined,
  ownerSignal?: AbortSignal,
): Effect.fn.Return<InvocationAttempt, SandboxAttemptCleanupError> {
  return yield* Effect.uninterruptible(
    Effect.gen(function* () {
      let cleanupCause: Cause.Cause<never> | undefined;

      const primary = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const duration = startTimer();
            const controller = new AbortController();
            const cancel = (): void => controller.abort(signal?.reason);
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                signal?.addEventListener('abort', cancel, { once: true });

                if (signal?.aborted === true) cancel();
              }),
              () =>
                Effect.gen(function* () {
                  const released = yield* Effect.exit(
                    Effect.sync(() => signal?.removeEventListener('abort', cancel)),
                  );

                  if (Exit.isFailure(released))
                    cleanupCause = cleanupCause
                      ? Cause.combine(cleanupCause, released.cause)
                      : released.cause;
                }),
            );
            const cancelOwner = (): void => controller.abort(ownerSignal?.reason);
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                ownerSignal?.addEventListener('abort', cancelOwner, { once: true });

                if (ownerSignal?.aborted) cancelOwner();
              }),
              () =>
                Effect.gen(function* () {
                  const release = yield* Effect.exit(
                    Effect.sync(() => ownerSignal?.removeEventListener('abort', cancelOwner)),
                  );

                  if (Exit.isFailure(release))
                    cleanupCause = cleanupCause
                      ? Cause.combine(cleanupCause, release.cause)
                      : release.cause;
                }),
            );
            // The server deadline is primary. After one extra second, request SDK abort acknowledgement.
            yield* Effect.forkScoped(
              Effect.interruptible(
                Effect.gen(function* () {
                  yield* Effect.sleep(invocation.attemptTimeoutMs + 1_000);
                  controller.abort(
                    new DOMException('Sandbox attempt deadline expired', 'TimeoutError'),
                  );
                }),
              ),
            );

            // Keep draining after the cap. The server-enforced command timeout then confirms termination
            // before the retry loop may start another command in this case-scoped VM.
            const stdout = new BoundedOutputWritable(invocation.responseBytes);
            const stderr = new BoundedTailWritable(Math.min(4096, invocation.responseBytes));
            const capMessage = `Sandbox stdout exceeded the ${String(invocation.responseBytes)}-byte output cap`;

            const stderrDiagnostics = (): InvocationDiagnostics => {
              const stderrExcerpt = stderr.read();

              return stderrExcerpt === undefined
                ? {}
                : { stderrExcerpt: redactCutText(stderrExcerpt, invocation.secrets ?? []) };
            };

            const fail = (
              error: AgentInvocationError,
              diagnostics: InvocationDiagnostics,
              rawExcerpt?: InvocationAttempt['rawExcerpt'],
            ): InvocationAttempt =>
              createFailedAttempt(error, { diagnostics, durationMs: duration(), rawExcerpt });

            /** Classifies an SDK rejection, which leaves the remote command's state unconfirmed. */
            const interruptedError = (): AgentInvocationError => {
              // Cancellation outranks a cap breach, which outranks the attempt deadline.
              if (stdout.exceeded && signal?.aborted !== true) {
                return new AgentInvocationError('output_cap_exceeded', capMessage);
              }

              if (signal?.aborted === true || controller.signal.aborted) {
                return abortedError(signal, 'Sandbox agent invocation');
              }

              return new AgentInvocationError('network', 'Sandbox agent invocation failed');
            };

            return yield* Effect.gen(function* () {
              const prepared = yield* tryOwned(AgentInvocationError, () =>
                materializeCli(invocation.argv, request, invocation.mapping),
              );

              const requestDocument = prepared.stdin ?? '';

              if (Buffer.byteLength(requestDocument) > invocation.responseBytes) {
                return fail(
                  new AgentInvocationError(
                    'output_cap_exceeded',
                    'Sandbox request exceeds limits.response_bytes.',
                  ),
                  {},
                );
              }

              yield* Effect.tryPromise({
                try: (foreignSignal) =>
                  sdk.writeFiles([{ path: REQUEST_PATH, content: requestDocument }], {
                    signal: AbortSignal.any([foreignSignal, controller.signal]),
                  }),
                catch: interruptedError,
              });

              if (controller.signal.aborted) {
                return fail(interruptedError(), stderrDiagnostics());
              }

              const [command, ...args] = prepared.command;

              const result = yield* Effect.tryPromise({
                try: (foreignSignal) =>
                  sdk.runCommand({
                    cmd: 'sh',
                    args: ['-c', STDIN_WRAPPER, REQUEST_PATH, command, ...args],
                    cwd:
                      invocation.cwd === undefined
                        ? SANDBOX_WORKSPACE
                        : `${SANDBOX_WORKSPACE}/${invocation.cwd}`,
                    env: invocation.env,
                    stdout,
                    stderr,
                    signal: AbortSignal.any([foreignSignal, controller.signal]),
                    timeoutMs: invocation.attemptTimeoutMs,
                  }),
                catch: interruptedError,
              });

              const excerpt = createRawExcerpt(
                redactCutText(
                  {
                    text: stdout.buffer().toString('utf8'),
                    cut: stdout.exceeded ? 'end' : undefined,
                  },
                  invocation.secrets ?? [],
                ).text,
              );

              const rawExcerpt = stdout.exceeded
                ? { ...excerpt, truncated: true, sha256: stdout.digest() }
                : excerpt;

              const diagnostics = { ...stderrDiagnostics(), exitCode: result.exitCode };

              if (signal?.aborted === true) {
                return fail(
                  abortedError(signal, 'Sandbox agent invocation'),
                  diagnostics,
                  rawExcerpt,
                );
              }

              if (stdout.exceeded) {
                return fail(
                  new AgentInvocationError('output_cap_exceeded', capMessage),
                  diagnostics,
                  rawExcerpt,
                );
              }

              // The SDK reports a server-side command timeout as SIGKILL (137) at the deadline.
              const killedAtDeadline =
                controller.signal.aborted ||
                (result.exitCode === 137 &&
                  (result.durationMs ?? duration()) >= invocation.attemptTimeoutMs);

              if (killedAtDeadline) {
                return fail(
                  new AgentInvocationError('timeout', 'Sandbox agent invocation timed out'),
                  diagnostics,
                  rawExcerpt,
                );
              }

              if (result.exitCode !== 0) {
                return fail(
                  new AgentInvocationError(
                    'nonzero_exit',
                    `Sandbox agent exited with code ${String(result.exitCode)}`,
                  ),
                  diagnostics,
                  rawExcerpt,
                );
              }

              return yield* Effect.try({
                try: () => parseCliOutput(decodeCliStdout(stdout.buffer()), invocation.mapping),
                catch: (cause) =>
                  cause instanceof AgentInvocationError
                    ? cause
                    : new AgentInvocationError(
                        'invalid_envelope',
                        'Sandbox agent stdout was not valid JSON',
                        { cause },
                      ),
              }).pipe(
                Effect.match({
                  onFailure: (error) => fail(error, diagnostics, rawExcerpt),
                  onSuccess: (parsed) => ({
                    status: 'ok' as const,
                    raw: parsed,
                    diagnostics,
                    durationMs: duration(),
                    rawExcerpt,
                    warnings: [],
                  }),
                }),
              );
            }).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  const rawExcerpt = createRawExcerpt(
                    redactCutText(
                      {
                        text: stdout.buffer().toString('utf8'),
                        cut: stdout.exceeded ? 'end' : undefined,
                      },
                      invocation.secrets ?? [],
                    ).text,
                  );

                  return fail(
                    error,
                    { ...stderrDiagnostics(), sandboxCompletionConfirmed: false },
                    stdout.exceeded
                      ? { ...rawExcerpt, truncated: true, sha256: stdout.digest() }
                      : rawExcerpt,
                  );
                }),
              ),
            );
          }),
        ),
      );

      if (Exit.isFailure(primary)) {
        return yield* Effect.failCause(
          cleanupCause === undefined
            ? primary.cause
            : Cause.annotate(
                primary.cause,
                Context.make(SandboxAttemptCleanupDiagnostics, { cause: cleanupCause }),
              ),
        );
      }

      if (cleanupCause !== undefined) {
        return yield* Effect.fail(
          new SandboxAttemptCleanupError({ attempt: primary.value, cleanupCause }),
        );
      }

      return primary.value;
    }),
  );
});

/** Classifies a setup failure that is not already an invocation error. */
const setupError = (
  cause: unknown,
  callerSignal: AbortSignal | undefined,
  setupTimeout: AbortSignal,
): AgentInvocationError => {
  if (cause instanceof AgentInvocationError) return cause;

  if (callerSignal?.aborted === true || setupTimeout.aborted) {
    return abortedError(callerSignal, 'Vercel sandbox setup', { cause });
  }

  return new AgentInvocationError('spawn_failed', 'Vercel sandbox setup failed', { cause });
};

/** Exports terminal artifacts; a failure is recorded beside the result instead of replacing it. */
const exportArtifacts = Effect.fn('exportArtifacts')(function* (
  sdk: VercelSandboxSdk,
  artifacts: NonNullable<VercelSandbox['artifacts']>,
  artifactRoot: string,
  invocation: VercelSandboxInvocation,
  options: VercelSandboxCaseOptions,
) {
  const artifactTimeout = AbortSignal.timeout(invocation.attemptTimeoutMs);

  const artifactSignal =
    options.signal === undefined
      ? artifactTimeout
      : AbortSignal.any([options.signal, artifactTimeout]);

  return yield* publishTerminalArtifacts(sdk, artifacts, {
    projectRoot: options.projectRoot,
    artifactRoot,
    responseBytes: invocation.responseBytes,
    commandTimeoutMs: invocation.attemptTimeoutMs,
    signal: artifactSignal,
  }).pipe(
    Effect.as(undefined),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        if (Cause.hasDies(cause) || Cause.hasInterrupts(cause))
          return yield* Effect.failCause(cause);
        const error = yield* Effect.flip(Effect.failCause(cause));

        // Artifact cleanup is attached to the Cause, not necessarily to its typed error.
        return error instanceof AgentInvocationError
          ? error.copyWith({ effectCause: cause })
          : new AgentInvocationError('network', 'Sandbox artifact export failed', {
              cause: error,
              effectCause: cause,
            });
      }),
    ),
  );
});

/** Invokes one native CLI case in one fresh Vercel sandbox reused across its retries. */
const invokeVercelSandboxAgent = Effect.fn('invokeVercelSandboxAgent')(function* (
  sandbox: VercelSandbox,
  invocation: VercelSandboxInvocation,
  request: AgentRequest,
  options: VercelSandboxCaseOptions,
): Effect.fn.Return<InvocationResult, Error> {
  return yield* ownOperation((cancelled) =>
    Effect.gen(function* () {
      const ownerSignal = AbortSignal.any([cancelled, ...(options.signal ? [options.signal] : [])]);
      const { retries } = parseWithSchemaSync(retryBudgetSchema, invocation);
      const artifacts = sandbox.artifacts ?? [];
      const { artifactRoot } = options;

      if (artifacts.length > 0 && artifactRoot === undefined) {
        return yield* Effect.die(new TypeError('Sandbox artifacts require an output directory.'));
      }

      const credentials = yield* tryOwned(AgentInvocationError, () =>
        resolveVercelSandboxCredentials(options.credentialEnv ?? process.env),
      );

      let result: InvocationResult | undefined;
      let postRunError: AgentInvocationError | undefined;
      let cleanupConfirmed = true;
      let cleanupCause: Cause.Cause<Error> | undefined;
      const setupTimeout = AbortSignal.timeout(invocation.attemptTimeoutMs);

      const setupSignal = AbortSignal.any([ownerSignal, setupTimeout]);

      const primary = yield* Effect.exit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const created = yield* createCaseSandbox({
              credentials,
              factory: options.sandboxFactory,
              image: sandbox.image,
              timeoutMs: invocation.sandboxTimeoutMs,
              signal: setupSignal,
            });

            return yield* withRelease(
              Effect.gen(function* () {
                if (setupSignal.aborted)
                  return yield* Effect.fail(abortedError(options.signal, 'Vercel sandbox setup'));

                const uploads = yield* loadExplicitUploads(
                  options.projectRoot,
                  sandbox.files,
                  invocation.responseBytes,
                );

                const prepare = yield* foreign((foreignSignal) =>
                  created.runCommand({
                    cmd: 'mkdir',
                    args: ['-p', INTERNAL_ROOT, SANDBOX_WORKSPACE],
                    signal: AbortSignal.any([foreignSignal, setupSignal]),
                    timeoutMs: invocation.attemptTimeoutMs,
                  }),
                );

                if (prepare.exitCode !== 0)
                  return yield* Effect.fail(
                    new AgentInvocationError(
                      'spawn_failed',
                      'Could not prepare the sandbox workspace.',
                    ),
                  );

                if (uploads.length > 0)
                  yield* foreign((foreignSignal) =>
                    created.writeFiles(uploads, {
                      signal: AbortSignal.any([foreignSignal, setupSignal]),
                    }),
                  );

                if (setupSignal.aborted)
                  return yield* Effect.fail(abortedError(options.signal, 'Vercel sandbox setup'));
                result = yield* invokeWithRetries(
                  () =>
                    invokeSandboxAttempt(created, invocation, request, options.signal, cancelled),
                  retries,
                  invocation.mapping === undefined ? NATIVE_CLI_JSON_HINT : undefined,
                );

                if (artifactRoot !== undefined && artifacts.length > 0)
                  postRunError = yield* exportArtifacts(
                    created,
                    artifacts,
                    artifactRoot,
                    invocation,
                    options,
                  );
              }),
              Effect.gen(function* () {
                const stopped = yield* Effect.exit(
                  stopCaseSandbox(created, options.cleanupTimeoutMs),
                );

                if (Exit.isFailure(stopped)) {
                  cleanupConfirmed = false;
                  cleanupCause = stopped.cause;

                  return yield* Effect.failCause(stopped.cause);
                }
              }),
            );
          }),
        ),
      );

      if (Exit.isFailure(primary)) {
        // Defects and interruption remain native; release annotations retain cleanup evidence.
        if (Cause.hasDies(primary.cause) || Cause.hasInterrupts(primary.cause))
          return yield* Effect.failCause(primary.cause);

        // Native attempt cleanup failures retain their typed completed attempt.
        for (const reason of primary.cause.reasons) {
          if (Cause.isFailReason(reason) && reason.error instanceof SandboxAttemptCleanupError)
            return yield* Effect.failCause(primary.cause);
        }

        for (const reason of primary.cause.reasons) {
          if (
            Cause.isFailReason(reason) &&
            !(
              reason.error instanceof EnvironmentCleanupError &&
              result !== undefined &&
              !cleanupConfirmed
            )
          ) {
            // Nested setup cleanup has no attempt yet; keep its Cause instead of treating it as VM-stop evidence.
            postRunError = setupError(reason.error, options.signal, setupTimeout).copyWith({
              effectCause: primary.cause,
            });
          }
        }
      }

      if (postRunError === undefined && result !== undefined) {
        if (cleanupConfirmed) return result;

        const kept = keepCompletedReply(
          result,
          'The sandbox reply was kept. The Vercel sandbox may still be running.',
        );

        if (kept !== undefined)
          return {
            ...kept,
            diagnostics: { ...kept.diagnostics, sandboxCleanupConfirmed: false },
            attempts: kept.attempts.map((attempt, index) =>
              index === kept.attempts.length - 1
                ? {
                    ...attempt,
                    diagnostics: { ...attempt.diagnostics, sandboxCleanupConfirmed: false },
                  }
                : attempt,
            ),
          };
      }

      if (!cleanupConfirmed && postRunError === undefined)
        postRunError = new AgentInvocationError('network', 'Vercel sandbox cleanup failed', {
          cause: cleanupCause,
        });
      const cleanupDiagnostics = cleanupConfirmed ? {} : { sandboxCleanupConfirmed: false };

      if (result?.status === 'invocation_error') {
        const terminal = result.error;

        const error = terminal.copyWith({
          sandboxCleanupCause: cleanupCause,
          sandboxPostRunError: postRunError,
        });

        return {
          ...result,
          error,
          // The terminal attempt shares the terminal error, so it records the same evidence.
          attempts: result.attempts.map((attempt) =>
            attempt.status === 'invocation_error' && attempt.error === terminal
              ? { ...attempt, error }
              : attempt,
          ),
          diagnostics: {
            ...result.diagnostics,
            sandboxError: postRunError?.message ?? 'Sandbox execution did not produce a result.',
            ...cleanupDiagnostics,
          },
        };
      }

      const diagnostics: InvocationDiagnostics = { ...result?.diagnostics, ...cleanupDiagnostics };

      if (postRunError !== undefined) diagnostics.sandboxError = postRunError.message;

      const attempt = createFailedAttempt(
        postRunError?.copyWith({ sandboxCleanupCause: cleanupCause }) ??
          new AgentInvocationError('network', 'Sandbox execution did not produce a result.'),
        {
          diagnostics,
          durationMs: result?.durationMs ?? 0,
          rawExcerpt: result?.rawExcerpt,
        },
      );

      return { ...attempt, attempts: [...(result?.attempts ?? []), attempt] };
    }),
  );
});

export { invokeVercelSandboxAgent, isSandboxAttemptCleanupError, SandboxAttemptCleanupError };
