import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query';
import type { CaseSummaryPage } from '@tasdiq/core/records';

/** The run's case rows as one paged read. The Failed list and the case list share it. */
type RunCaseRead = UseInfiniteQueryResult<InfiniteData<CaseSummaryPage>>;

export type { RunCaseRead };
