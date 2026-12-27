import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import { errnoCode } from './errno-code.js';

const processOwnerSchema = Schema.Struct({
  pid: Schema.Finite.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }),
  ),
  hostname: Schema.String.check(Schema.isMinLength(1)),
  process_start_identity: Schema.optional(Schema.String),
  pid_namespace: Schema.optional(Schema.String),
  boot_id: Schema.optional(Schema.String),
});

type ProcessOwner = typeof processOwnerSchema.Type;

const execFileAsync = promisify(execFile);

/** Reads Linux stat field 22 after the process name, which can contain spaces and parentheses. */
const linuxStartIdentity = (contents: string): string | undefined => {
  const endOfName = contents.lastIndexOf(')');

  if (endOfName < 0) return;

  const startTicks = contents
    .slice(endOfName + 2)
    .trim()
    .split(/\s+/u)[19];

  if (startTicks !== undefined && /^\d+$/u.test(startTicks)) return startTicks;
};

/** Reads the kernel start identity without relying on the host wall clock. */
const readStartIdentity = async (pid: number): Promise<string | undefined> => {
  if (process.platform === 'linux')
    return linuxStartIdentity(await readFile(`/proc/${pid}/stat`, 'utf8'));

  if (process.platform !== 'darwin') return;

  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    timeout: 2_000,
  });

  return stdout.trim() || undefined;
};

let ownerReceipt: Promise<ProcessOwner> | undefined;

/** Records the host, namespace and start identity once for this CLI process. */
const currentProcessOwner = () =>
  Effect.promise(() => {
    ownerReceipt ??= (async () => {
      const owner: ProcessOwner = {
        hostname: hostname(),
        pid: process.pid,
        process_start_identity: await readStartIdentity(process.pid).catch(() => undefined),
      };

      if (process.platform !== 'linux') return owner;

      const [namespace, boot, self] = await Promise.allSettled([
        readlink('/proc/self/ns/pid'),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
        readFile('/proc/self/stat', 'utf8'),
      ]);

      if (self.status !== 'fulfilled' || !self.value.startsWith(`${process.pid} `)) return owner;

      return {
        ...owner,
        pid_namespace: namespace.status === 'fulfilled' ? namespace.value : undefined,
        boot_id: boot.status === 'fulfilled' ? boot.value.trim() : undefined,
      };
    })();

    return ownerReceipt;
  });

/** Checks the owner in the same PID space and preserves uncertainty when identity is unavailable. */
const inspectProcessOwner = Effect.fn('inspectProcessOwner')(function* (owner: ProcessOwner) {
  const local = yield* currentProcessOwner();

  if (
    owner.hostname !== local.hostname ||
    owner.pid_namespace !== local.pid_namespace ||
    owner.boot_id !== local.boot_id ||
    (process.platform === 'linux' && (!local.pid_namespace || !local.boot_id))
  )
    return 'unknown' as const;

  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    const code = errnoCode(error);

    if (code === 'ESRCH') return 'gone' as const;

    if (code !== 'EPERM') return 'unknown' as const;
  }

  if (owner.process_start_identity === undefined) return 'unknown' as const;

  const identity =
    owner.pid === local.pid
      ? local.process_start_identity
      : yield* Effect.tryPromise(() => readStartIdentity(owner.pid)).pipe(
          Effect.orElseSucceed(() => undefined),
        );

  if (identity === undefined) return 'unknown' as const;

  return identity === owner.process_start_identity ? ('live' as const) : ('gone' as const);
});

export { currentProcessOwner, inspectProcessOwner, processOwnerSchema, type ProcessOwner };
