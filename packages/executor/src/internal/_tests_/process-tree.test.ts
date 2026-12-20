import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { describe, expect, it, vi } from 'vitest';

import {
  describeDescendantRows,
  killProcessTree,
  listDescendantProcesses,
  parseIdentitySnapshot,
  spawnInProcessGroup,
} from '../process-tree.js';
import { findDescendantRows, parseProcessTable, processTableSampler } from '../process-table.js';

const row = (processId: number, parentProcessId: number): string => {
  return `${String(processId).padStart(5)} ${String(parentProcessId).padStart(5)} Thu Aug  6 19:00:00 2026`;
};

const STARTED_AT = 'Thu Aug  6 19:00:00 2026';

describe('findDescendantRows', () => {
  it('finds deep descendant chains while excluding reparented rows', () => {
    const table = parseProcessTable(
      [row(100, 1), row(101, 100), row(102, 101), row(103, 102), row(104, 1)].join('\n'),
    );

    expect(findDescendantRows(table, [100])).toEqual([
      { processId: 101, parentProcessId: 100, startedAt: STARTED_AT },
      { processId: 102, parentProcessId: 101, startedAt: STARTED_AT },
      { processId: 103, parentProcessId: 102, startedAt: STARTED_AT },
    ]);
  });

  it('ignores malformed rows and terminates self-referencing parent loops', () => {
    const table = parseProcessTable(
      ['not ps output', row(200, 200), row(201, 200), '202 nope Thu Aug 6 broken'].join('\n'),
    );

    expect(findDescendantRows(table, [200])).toEqual([
      { processId: 201, parentProcessId: 200, startedAt: STARTED_AT },
    ]);
  });
});

describe('parseIdentitySnapshot', () => {
  it('parses every row returned by one batched ps identity query', () => {
    const snapshot = [
      '101 Thu Aug  6 19:00:00 2026 /usr/bin/child',
      '102 Thu Aug  6 19:00:01 2026 /usr/bin/grandchild',
      'malformed',
    ].join('\n');

    expect(parseIdentitySnapshot(snapshot)).toEqual([
      { processId: 101, startedAt: 'Thu Aug  6 19:00:00 2026', command: '/usr/bin/child' },
      {
        processId: 102,
        startedAt: 'Thu Aug  6 19:00:01 2026',
        command: '/usr/bin/grandchild',
      },
    ]);
  });
});

/** Runs `run` with PATH pointing at a directory whose only `ps` is the script built for it. */
const withStubPs = async (
  script: (directory: string) => string,
  run: (directory: string) => Promise<void>,
) => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-stub-ps-'));
  await writeFile(join(directory, 'ps'), script(directory), { mode: 0o755 });

  try {
    vi.stubEnv('PATH', directory);
    await run(directory);
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
};

describe('listDescendantProcesses', () => {
  it('reports a failed table scan as unavailable, never as an empty tree', async () => {
    await withStubPs(
      () => '#!/bin/sh\nexit 2\n',
      async () => {
        await expect(Effect.runPromise(listDescendantProcesses(process.pid))).resolves.toEqual({
          identities: [],
          available: false,
        });
      },
    );
  });

  it('kills and reaps its ps when the caller gives up', async () => {
    await withStubPs(
      (directory) => `#!/bin/sh\necho $$ > "${join(directory, 'ps-pid')}"\nexec /bin/sleep 30\n`,
      async (directory) => {
        const pidFile = join(directory, 'ps-pid');

        await Effect.runPromise(
          Effect.gen(function* () {
            const observation = yield* Effect.forkChild(listDescendantProcesses(process.pid));
            // Interrupt once the stub has started, while its scan is still pending. Starting a
            // shell can take over a second on a loaded host, so wait up to 5 s.
            yield* Effect.tryPromise(() =>
              vi.waitFor(() => readFile(pidFile, 'utf8'), { timeout: 5000 }),
            );
            yield* Fiber.interrupt(observation);
          }),
        );

        const scanPid = Number((await readFile(pidFile, 'utf8')).trim());
        expect(() => process.kill(scanPid, 0)).toThrow();
      },
    );
  });
});

describe('describeDescendantRows', () => {
  it('drops a pid whose start time no longer matches the table row', async () => {
    const child = spawnInProcessGroup([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
    });

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      const processId = child.pid ?? -1;

      const startedAt = execFileSync('ps', ['-o', 'lstart=', '-p', String(processId)])
        .toString()
        .trim();

      const described = await Effect.runPromise(
        describeDescendantRows(
          [
            { processId, parentProcessId: process.pid, startedAt },
            { processId, parentProcessId: process.pid, startedAt: 'Thu Aug  6 19:00:00 2026' },
          ],
          Date.now() + 2000,
        ),
      );

      // Only the row whose lstart still matches survives, now carrying its command.
      expect(described).toHaveLength(1);
      expect(described?.[0]).toMatchObject({ processId, startedAt });
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  });
});

describe('killProcessTree', () => {
  it('reports no survivors once every tracked descendant is gone', async () => {
    // The parent keeps one child; killing the group must leave nothing for ps -p to report.
    const program = `require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;

    const child = spawnInProcessGroup([process.execPath, '-e', program], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
    });

    const closed = new Promise((resolve) => child.once('close', resolve));

    let descendants: Effect.Success<ReturnType<typeof listDescendantProcesses>> = {
      identities: [],
      available: false,
    };

    // One attempt is a table scan plus a targeted comm query, which can pass 1 s under load.
    await vi.waitFor(async () => {
      descendants = await Effect.runPromise(listDescendantProcesses(child.pid ?? -1));
      expect(descendants.identities).toHaveLength(1);
      expect(descendants.available).toBe(true);
    }, 5000);

    const survivors = await Effect.runPromise(
      killProcessTree(child, {
        graceMs: 200,
        initialDescendants: descendants.identities,
        initialObservationAvailable: descendants.available,
        signalProcessGroup: true,
      }),
    );

    await closed;

    expect(survivors).toEqual({ unreapedProcessIds: [], cleanupConfirmed: true });
  }, 15_000);
  it('escalates an owned child that ignores TERM and confirms close', async () => {
    const child = spawnInProcessGroup(
      [
        process.execPath,
        '-e',
        "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);",
      ],
      { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
    );

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));

      const survivors = await Effect.runPromise(
        killProcessTree(child, {
          graceMs: 50,
          signalProcessGroup: true,
        }),
      );

      await closed;
      expect(survivors).toEqual({ unreapedProcessIds: [], cleanupConfirmed: true });
      expect(child.signalCode).toBe('SIGKILL');
    } finally {
      await Effect.runPromise(killProcessTree(child, { graceMs: 0, signalProcessGroup: true }));
      await closed;
    }
  });

  it('returns only after the group SIGKILL has reaped a TERM-resistant child with no descendants', async () => {
    // With nothing tracked, no `ps` runs after the group SIGKILL, so the sweep itself must wait
    // for the direct child to be reaped before it reports cleanup as confirmed.
    const child = spawnInProcessGroup(
      [
        process.execPath,
        '-e',
        "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);",
      ],
      { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
    );

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const processId = child.pid ?? -1;

    try {
      await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));

      const cleanup = await Effect.runPromise(
        killProcessTree(child, { graceMs: 50, signalProcessGroup: true }),
      );

      // Checked synchronously on return, before the event loop can deliver the exit.
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      let probeError: unknown;

      try {
        process.kill(processId, 0);
      } catch (error) {
        probeError = error;
      }

      expect(probeError).toMatchObject({ code: 'ESRCH' });
      expect(cleanup).toEqual({ unreapedProcessIds: [], cleanupConfirmed: true });
    } finally {
      await Effect.runPromise(killProcessTree(child, { graceMs: 0, signalProcessGroup: true }));
      await closed;
    }
  });

  it('joins a cleanup sweep before honoring fiber interruption', async () => {
    const child = spawnInProcessGroup(
      [
        process.execPath,
        '-e',
        "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);",
      ],
      { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
    );

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
      await Effect.runPromise(
        Effect.gen(function* () {
          const sweep = yield* Effect.forkChild(
            killProcessTree(child, {
              graceMs: 75,
              signalProcessGroup: true,
            }),
          );

          yield* Effect.sleep(10);
          yield* Fiber.interrupt(sweep);
        }),
      );
      await closed;
      expect(child.signalCode).toBe('SIGKILL');
    } finally {
      await Effect.runPromise(killProcessTree(child, { graceMs: 0, signalProcessGroup: true }));
      await closed;
    }
  });

  it('does not signal an identity whose start time no longer matches', async () => {
    const child = spawnInProcessGroup(
      [process.execPath, '-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
      { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
    );

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
      expect(child.pid).toBeDefined();

      const survivors = await Effect.runPromise(
        killProcessTree(child, {
          graceMs: 0,
          signalProcessGroup: false,
          initialDescendants: [
            { processId: child.pid!, startedAt: 'stale identity', command: 'node' },
          ],
        }),
      );

      expect(survivors).toEqual({ unreapedProcessIds: [], cleanupConfirmed: true });
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      await Effect.runPromise(killProcessTree(child, { graceMs: 0, signalProcessGroup: true }));
      await closed;
    }
  });
  it('stops waiting out the grace once the group is dead when discovery is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-failing-ps-'));
    await writeFile(join(directory, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

    const child = spawnInProcessGroup(
      [process.execPath, '-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
      { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
    );

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
      vi.stubEnv('PATH', directory);
      const started = Date.now();

      const cleanup = await Effect.runPromise(
        killProcessTree(child, { graceMs: 4000, signalProcessGroup: true }),
      );

      // The child dies on SIGTERM, so the sweep returns long before the 4 s grace ends.
      expect(Date.now() - started).toBeLessThan(2000);
      expect(cleanup).toEqual({ unreapedProcessIds: [], cleanupConfirmed: false });
      await closed;
      expect(child.signalCode).toBe('SIGTERM');
    } finally {
      vi.unstubAllEnvs();
      child.kill('SIGKILL');
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('signals the group before the targeted query that names discovered descendants', async () => {
    // The stub's full table lists one descendant of the agent. Its first targeted query then
    // blocks until the test sees the agent die of SIGTERM. Had SIGTERM waited for that query,
    // the agent would still be alive when the query's own ps bound killed it.
    const stub = (directory: string) => `#!/bin/sh
case "$*" in
  *-Ao*)
    read root < "${join(directory, 'root')}"
    echo "$$ $root ${STARTED_AT}"
    exit 0
    ;;
esac
if [ ! -e "${join(directory, 'queried')}" ]; then
  : > "${join(directory, 'queried')}"
  while [ ! -e "${join(directory, 'release')}" ]; do /bin/sleep 0.01; done
  echo released > "${join(directory, 'order')}"
fi
exit 1
`;

    await withStubPs(stub, async (directory) => {
      vi.unstubAllEnvs();

      const child = spawnInProcessGroup(
        [process.execPath, '-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
        { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
      );

      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

      try {
        await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
        await writeFile(join(directory, 'root'), String(child.pid));
        vi.stubEnv('PATH', directory);

        const cleanup = Effect.runPromise(
          killProcessTree(child, { graceMs: 4000, signalProcessGroup: true }),
        );

        await exited;
        await writeFile(join(directory, 'release'), '');

        await expect(cleanup).resolves.toEqual({ unreapedProcessIds: [], cleanupConfirmed: true });
        expect(child.signalCode).toBe('SIGTERM');
        // The blocked query saw the release, so SIGTERM went out while it was still running.
        expect(await readFile(join(directory, 'order'), 'utf8')).toBe('released\n');
      } finally {
        vi.unstubAllEnvs();
        child.kill('SIGKILL');
        await closed;
      }
    });
  });

  it('asks the shared sampler for urgent scans on the kill path', async () => {
    // Kill-path discovery must never queue behind other callers' scans.
    const observe = vi.spyOn(processTableSampler, 'observe');

    const child = spawnInProcessGroup([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
    });

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      await Effect.runPromise(killProcessTree(child, { graceMs: 0, signalProcessGroup: true }));

      expect(observe).toHaveBeenCalled();
      expect(observe.mock.calls.map(([request]) => request.urgent)).not.toContain(undefined);
      expect(observe.mock.calls.map(([request]) => request.urgent)).not.toContain(false);
    } finally {
      observe.mockRestore();
      child.kill('SIGKILL');
      await closed;
    }
  });

  it('bounds an unresponsive ps observation inside a masked cleanup sweep', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-stalled-ps-'));
    const pidFile = join(directory, 'ps-pid');
    await writeFile(
      join(directory, 'ps'),
      `#!/bin/sh
 echo $$ > "${pidFile}"
 exec /bin/sleep 30
`,
      { mode: 0o755 },
    );

    const child = spawnInProcessGroup([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
    });

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    try {
      vi.stubEnv('PATH', directory);
      const started = Date.now();

      const survivors = await Effect.runPromise(
        killProcessTree(child, {
          graceMs: 0,
          signalProcessGroup: true,
        }),
      );

      const snapshotPid = Number((await readFile(pidFile, 'utf8')).trim());
      expect(Date.now() - started).toBeLessThan(4000);
      expect(survivors).toEqual({ unreapedProcessIds: [], cleanupConfirmed: false });
      expect(() => process.kill(snapshotPid, 0)).toThrow();
      await closed;
    } finally {
      vi.unstubAllEnvs();
      await Effect.runPromise(killProcessTree(child, { graceMs: 0, signalProcessGroup: true }));
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  }, 7000);
});

it('retains verified survivors without confirming cleanup', async () => {
  const child = spawnInProcessGroup(
    [process.execPath, '-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
    { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
  );

  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const send = process.kill.bind(process);
  let restoreSignals: (() => void) | undefined;

  try {
    await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
    const snapshot = await Effect.runPromise(listDescendantProcesses(process.pid));
    const identity = snapshot.identities.find((candidate) => candidate.processId === child.pid);
    expect(identity).toBeDefined();

    if (identity === undefined) throw new Error('Owned fixture identity was not observed');

    // Emulate denied termination only for this owned fixture; every observation still uses real ps.
    const signals = vi
      .spyOn(process, 'kill')
      .mockImplementation((pid, signal) =>
        pid === child.pid && (signal === 'SIGTERM' || signal === 'SIGKILL')
          ? true
          : send(pid, signal),
      );

    restoreSignals = () => {
      signals.mockRestore();
    };

    const cleanup = await Effect.runPromise(
      killProcessTree(child, {
        graceMs: 0,
        signalProcessGroup: false,
        initialDescendants: [identity],
        initialObservationAvailable: snapshot.available,
      }),
    );

    expect(cleanup).toEqual({ unreapedProcessIds: [child.pid], cleanupConfirmed: false });
    expect(() => send(child.pid!, 0)).not.toThrow();
  } finally {
    restoreSignals?.();
    child.kill('SIGKILL');
    await closed;
  }
}, 10_000);
