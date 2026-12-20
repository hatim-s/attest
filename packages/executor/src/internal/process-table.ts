/** Full-table query without `comm`, which roughly doubles scan time; callers fetch it per descendant. */
const PROCESS_TABLE_ARGS = ['-Ao', 'pid=,ppid=,lstart='] as const;

const PROCESS_TABLE_ROW_PATTERN =
  /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s.*)?$/;

/** One row of the full table. `startedAt` (lstart) is the identity check against pid reuse. */
type ProcessTableRow = { processId: number; parentProcessId: number; startedAt: string };

/** Rows indexed by parent pid, parsed once per scan and walked from any number of roots. */
type ProcessTable = ReadonlyMap<number, readonly ProcessTableRow[]>;

/** Parses `ps -Ao pid=,ppid=,lstart=` output into a ppid index; malformed rows are skipped. */
const parseProcessTable = (text: string): ProcessTable => {
  const table = new Map<number, ProcessTableRow[]>();

  for (const line of text.split('\n')) {
    const match = PROCESS_TABLE_ROW_PATTERN.exec(line);
    const processId = Number(match?.[1]);
    const parentProcessId = Number(match?.[2]);
    const startedAt = match?.[3];

    if (!Number.isSafeInteger(processId) || !Number.isSafeInteger(parentProcessId)) continue;

    if (startedAt === undefined) continue;
    const siblings = table.get(parentProcessId) ?? [];
    siblings.push({ processId, parentProcessId, startedAt });
    table.set(parentProcessId, siblings);
  }

  return table;
};

/**
 * Returns every row reachable from `rootProcessIds` through the ppid chain, excluding the roots.
 * The visited set stops self-parent rows and loops.
 */
const findDescendantRows = (
  table: ProcessTable,
  rootProcessIds: readonly number[],
): ProcessTableRow[] => {
  const descendants: ProcessTableRow[] = [];
  const visited = new Set(rootProcessIds);
  const pending = [...rootProcessIds];

  for (let index = 0; index < pending.length; index += 1) {
    for (const row of table.get(pending[index] ?? -1) ?? []) {
      if (visited.has(row.processId)) continue;
      visited.add(row.processId);
      descendants.push(row);
      pending.push(row.processId);
    }
  }

  return descendants;
};

export {
  findDescendantRows,
  parseProcessTable,
  PROCESS_TABLE_ARGS,
  type ProcessTable,
  type ProcessTableRow,
};
