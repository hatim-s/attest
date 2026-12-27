import { useEffect } from 'react';
import type { UseInfiniteQueryResult } from '@tanstack/react-query';

type PagedRead = Pick<
  UseInfiniteQueryResult,
  'data' | 'hasNextPage' | 'isFetching' | 'isFetchNextPageError' | 'fetchNextPage'
>;

/**
 * Reads the next page of a list, one after another, for as long as `wanted` holds and pages remain.
 * Search and filters want every page; a page that shows a hundred rows wants only those. A failed
 * page stops the walk, so the caller has to offer another try.
 */
const useRemainingPages = (read: PagedRead, wanted: boolean) => {
  const { data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = read;

  useEffect(() => {
    if (wanted && data !== undefined && hasNextPage && !isFetching && !isFetchNextPageError)
      // Two sections of one page may ask at once; the second joins the first request.
      void fetchNextPage({ cancelRefetch: false });
  }, [wanted, data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
};

export { useRemainingPages, type PagedRead };
