import { useId, useState } from 'react';
import type { CaseSummary, EvalSlice } from '@attest/core/records';
import { useRemainingPages } from '../../api/queries/remaining-pages.js';
import { ReadError } from '../../components/errors/read-error.js';
import { MoreRows, ROW_STEP } from '../../components/more-rows.js';
import { RunCaseList } from './run-case-list.js';
import type { RunCaseRead } from './run-case-read.js';

type RunCasesProps = {
  projectKey: string;
  slice: EvalSlice;
  read: RunCaseRead;
  /** The run's loaded case rows, in run order. */
  rows: readonly CaseSummary[];
  /** Position of each case in the run, counted from 1. */
  positions: ReadonlyMap<string, number>;
  /** The text searched for, kept in the address so it survives a visit to a case. */
  search: string | undefined;
  onSearch: (search: string | undefined) => void;
};

/**
 * Every case of the run, a hundred rows at a time. The heading counts the whole run, and a search
 * reads the pages that are not loaded yet.
 */
const RunCases = (props: RunCasesProps) => {
  const { projectKey, slice, read, rows, positions, search, onSearch } = props;
  const searchId = useId();
  const [limit, setLimit] = useState(ROW_STEP);
  const query = search?.trim().toLowerCase() ?? '';

  useRemainingPages(read, query !== '' || rows.length < limit);

  const matching =
    query === '' ? rows : rows.filter((row) => row.caseId.toLowerCase().includes(query));

  const list = () => {
    if (rows.length === 0)
      return read.error === null ? (
        <p className="attest-dim">
          {read.isPending ? 'Loading cases...' : 'No case of this eval has a result yet.'}
        </p>
      ) : (
        <ReadError
          title="Could not load the cases"
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      );

    if (matching.length === 0)
      return read.hasNextPage ? null : (
        <div className="attest-nores" role="status">
          <span>No cases match</span>
          <button
            type="button"
            className="attest-chip-x"
            aria-label={`Remove "${search}"`}
            onClick={() => onSearch(undefined)}
          >
            {`"${search}"`}
            <span aria-hidden="true">&times;</span>
          </button>
        </div>
      );

    return (
      <RunCaseList
        projectKey={projectKey}
        runId={slice.runId}
        cases={matching.slice(0, limit)}
        positions={positions}
      />
    );
  };

  return (
    <section aria-labelledby="attest-cases-h">
      <div className="attest-sec-row">
        <h2 className="attest-sec-h" id="attest-cases-h">
          All cases{' '}
          <span className="attest-dim">
            {query === '' || read.hasNextPage
              ? slice.counts.recorded
              : `${matching.length} of ${slice.counts.recorded}`}
          </span>
        </h2>
        <label className="attest-sr-only" htmlFor={searchId}>
          Search the cases of this run by id
        </label>
        <input
          id={searchId}
          className="attest-search"
          type="search"
          placeholder="Search case ids"
          autoComplete="off"
          value={search ?? ''}
          onChange={(event) => onSearch(event.target.value === '' ? undefined : event.target.value)}
        />
      </div>
      {list()}
      <MoreRows
        read={read}
        matching={matching.length}
        limit={limit}
        loaded={rows.length}
        total={slice.counts.recorded}
        filtering={query !== ''}
        onMore={() => setLimit(limit + ROW_STEP)}
      />
    </section>
  );
};

export { RunCases };
