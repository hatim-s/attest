import * as Effect from 'effect/Effect';
import * as Deferred from 'effect/Deferred';
import * as Fiber from 'effect/Fiber';
import * as Exit from 'effect/Exit';
import { finishWithRelease } from '../../internal/lifecycle-cause.js';
import {
  killProcessTree,
  listDescendantProcesses,
  redactTransportText,
  processCleanupWarnings,
  spawnInProcessGroup,
} from '@attest/executor/invoke';

import { isSensitiveFieldName } from '../../internal/redaction.js';
import { LocalError } from '../../errors/index.js';

const HOOK_TERMINATION_GRACE_MS = 1_000;

const HOOK_STDERR_BYTES = 4_096;

const HOOK_STDERR_CAPTURE_BYTES = 1_048_576;

type HookCommand = { argv: readonly string[]; timeout_ms?: number };

type HookPhase =
  'after_agent' | 'after_evaluation' | 'after_case' | 'after_run' | 'before_case' | 'before_run';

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

/** Keeps whole raw evidence until it can be redacted, then retains the newest safe bytes. */
const hookStderr = (
  chunks: readonly Buffer[],
  size: number,
  env: Record<string, string>,
): string => {
  if (size === 0) return '';

  if (size > HOOK_STDERR_CAPTURE_BYTES)
    return ' Stderr omitted because it exceeded the capture limit.';

  const secrets = Object.entries({ ...process.env, ...env }).flatMap(([key, value]) =>
    value !== undefined && isSensitiveFieldName(key) ? [value] : [],
  );

  const redacted = redactTransportText(
    Buffer.concat(chunks, size).toString('utf8'),
    secrets,
  ).trim();

  if (redacted.length === 0) return '';
  const bytes = Buffer.from(redacted, 'utf8');

  if (bytes.length <= HOOK_STDERR_BYTES) return ` Stderr: ${redacted}`;
  let start = bytes.length - HOOK_STDERR_BYTES;

  while (((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;

  return ` Stderr: [stderr truncated]\n${bytes.toString('utf8', start)}`;
};

/** Runs one argv-only hook with identity-checked process-tree cleanup on every terminal path. */
const runHookCommand = Effect.fn('runHookCommand')(function* (options: {
  command: HookCommand;
  cwd: string;
  env: Record<string, string>;
  phase: HookPhase;
  signal?: AbortSignal;
  timeoutMs: number;
}) {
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
      const stderr: Buffer[] = [];
      let stderrLength = 0;

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrLength > HOOK_STDERR_CAPTURE_BYTES) return;

        stderrLength += chunk.byteLength;

        if (stderrLength > HOOK_STDERR_CAPTURE_BYTES) stderr.length = 0;
        else stderr.push(chunk);
      });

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
        const diagnostic = hookStderr(stderr, stderrLength, options.env);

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
