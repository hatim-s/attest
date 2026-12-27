import * as Effect from 'effect/Effect';
import * as Deferred from 'effect/Deferred';
import * as Fiber from 'effect/Fiber';
import * as Exit from 'effect/Exit';
import { finishWithRelease } from '../../internal/lifecycle-cause.js';
import {
  killProcessTree,
  listDescendantProcesses,
  BoundedTail,
  markCut,
  redactCutText,
  processCleanupWarnings,
  spawnInProcessGroup,
} from '@tasdiq/executor/invoke';

import { isSensitiveFieldName } from '../../internal/redaction.js';
import { LocalError } from '../../errors/index.js';

const HOOK_TERMINATION_GRACE_MS = 1_000;

const HOOK_STDERR_BYTES = 4_096;

type HookCommand = { argv: readonly string[]; timeout_ms?: number };

type HookPhase =
  'after_agent' | 'after_evaluation' | 'after_case' | 'after_run' | 'before_case' | 'before_run';

type HookOptions = {
  command: HookCommand;
  cwd: string;
  env: Record<string, string>;
  phase: HookPhase;
  /** Values bound to the run, read only when a failed hook has printed something. */
  secrets: Effect.Effect<readonly string[]>;
  signal?: AbortSignal;
  timeoutMs: number;
};

class HookCommandError extends LocalError {
  readonly cleanupConfirmed: boolean;

  constructor(message: string, cleanupConfirmed = true) {
    super('run_failed', message);
    this.name = 'HookCommandError';
    this.cleanupConfirmed = cleanupConfirmed;
  }
}

/**
 * Reads the abort flag through a call so TypeScript does not keep the narrowing from an earlier
 * check; the signal can abort while the hook spawns.
 */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/** Redacts the newest stderr bytes, including a secret cut at the start of the excerpt. */
const hookStderr = Effect.fn('hookStderr')(function* (
  stderr: BoundedTail,
  { env, secrets }: Pick<HookOptions, 'env' | 'secrets'>,
) {
  const excerpt = stderr.read();

  if (excerpt === undefined) return '';

  const named = Object.entries({ ...process.env, ...env }).flatMap(([key, value]) =>
    value !== undefined && isSensitiveFieldName(key) ? [value] : [],
  );

  const safe = redactCutText(excerpt, [...named, ...(yield* secrets)]);

  return safe.text.trim() === '' ? '' : ` Stderr: ${markCut(safe).trim()}`;
});

/** Runs one argv-only hook with identity-checked process-tree cleanup on every terminal path. */
const runHookCommand = Effect.fn('runHookCommand')(function* (options: HookOptions) {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const [file, ...argumentsList] = options.command.argv;

      if (file === undefined) return;

      if (isAborted(options.signal)) {
        return yield* Effect.fail(new HookCommandError(`Eval ${options.phase} hook was aborted.`));
      }

      const child = spawnInProcessGroup([file, ...argumentsList], {
        cwd: options.cwd,
        env: options.env,
      });

      child.stdin?.end();
      child.stdout?.resume();
      const stderr = new BoundedTail(HOOK_STDERR_BYTES);
      child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk));

      const terminationRequested = Deferred.makeUnsafe<void>();

      const close = new Promise<void>((resolve) => child.once('close', () => resolve()));

      type Terminal =
        | { type: 'abort' }
        | { type: 'close'; exitCode: number | null }
        | { type: 'spawn_error' }
        | { type: 'timeout' };

      let resolveTerminal: (terminal: Terminal) => void = () => undefined;
      let resolved = false;

      const resolveOnce = (terminal: Terminal): void => {
        if (resolved) return;
        resolved = true;
        resolveTerminal(terminal);
      };

      const terminal = new Promise<Terminal>((resolve) => {
        resolveTerminal = resolve;
      });

      child.once('error', () => resolveOnce({ type: 'spawn_error' }));
      child.once('close', (exitCode) => resolveOnce({ type: 'close', exitCode }));

      const timeout = setTimeout(
        () => resolveOnce({ type: 'timeout' }),
        options.command.timeout_ms ?? options.timeoutMs,
      );

      const abort = (): void => resolveOnce({ type: 'abort' });
      options.signal?.addEventListener('abort', abort, { once: true });

      if (isAborted(options.signal)) abort();

      const pid = child.pid;

      const observer =
        pid === undefined
          ? undefined
          : yield* Effect.forkChild(listDescendantProcesses(pid, terminationRequested), {
              uninterruptible: true,
            });

      const primary = yield* Effect.exit(restore(Effect.promise(() => terminal)));
      const result: Terminal = Exit.isSuccess(primary) ? primary.value : { type: 'abort' };
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);

      if (result.type !== 'close') Deferred.doneUnsafe(terminationRequested, Effect.void);

      const snapshot = observer === undefined ? undefined : yield* Fiber.join(observer);

      const cleanupExit = yield* Effect.exit(
        killProcessTree(child, {
          graceMs: HOOK_TERMINATION_GRACE_MS,
          initialDescendants: snapshot?.identities,
          initialObservationAvailable: snapshot?.available !== false || snapshot.stopped === true,
          signalProcessGroup: result.type !== 'close',
        }),
      );

      yield* Effect.promise(() => close);

      if (Exit.isFailure(primary)) {
        yield* finishWithRelease(primary, [cleanupExit]);

        return;
      }

      if (Exit.isFailure(cleanupExit)) return yield* Effect.failCause(cleanupExit.cause);
      const cleanupConfirmed = cleanupExit.value.cleanupConfirmed;

      const warnings = processCleanupWarnings(cleanupExit.value, `Eval ${options.phase} hook`);
      const cleanupSuffix = warnings.map(({ message }) => ` ${message}`).join('');

      if (result.type === 'timeout')
        return yield* Effect.fail(
          new HookCommandError(
            `Eval ${options.phase} hook timed out.${cleanupSuffix}`,
            cleanupConfirmed,
          ),
        );

      if (result.type === 'abort')
        return yield* Effect.fail(
          new HookCommandError(
            `Eval ${options.phase} hook was aborted.${cleanupSuffix}`,
            cleanupConfirmed,
          ),
        );

      if (result.type === 'spawn_error')
        return yield* Effect.fail(
          new HookCommandError(`Eval ${options.phase} hook could not start.`),
        );

      if (result.exitCode !== 0) {
        const diagnostic = yield* hookStderr(stderr, options);

        return yield* Effect.fail(
          new HookCommandError(
            `Eval ${options.phase} hook exited with code ${String(result.exitCode)}.${diagnostic}${cleanupSuffix}`,
            cleanupConfirmed,
          ),
        );
      }

      return warnings;
    }),
  );
});

export { HookCommandError, runHookCommand, type HookCommand, type HookPhase };
