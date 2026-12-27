import { isLiveSource, type DashboardSource } from '../dashboard-source.js';

const RUNNING_POLL_MS = 5_000;

const RUN_POLL_MS = 2_000;

/** Idle reads refetch on window focus once they are this old. */
const IDLE_STALE_MS = 30_000;

/**
 * Refresh policy for live reads: poll every 5 s while a run executes, otherwise refetch on focus
 * after 30 s. A snapshot never changes, so it never polls and never goes stale.
 */
const refreshPolicy = (
  source: DashboardSource,
  running: boolean,
): { staleTime: number; refetchInterval: number | false } =>
  isLiveSource(source)
    ? { staleTime: IDLE_STALE_MS, refetchInterval: running ? RUNNING_POLL_MS : false }
    : { staleTime: Infinity, refetchInterval: false };

/**
 * How an open page learns that something changed, including a run started in a terminal: it reads
 * one small overview every 5 s. React Query stops the timer while the tab is hidden, and a
 * snapshot has nothing new to report.
 */
const overviewPolicy = (source: DashboardSource) => refreshPolicy(source, true);

const runRefetchInterval = (source: DashboardSource, running: boolean): number | false =>
  isLiveSource(source) && running ? RUN_POLL_MS : false;

export { overviewPolicy, refreshPolicy, runRefetchInterval };
