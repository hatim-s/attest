import type { PagedRead } from '../api/queries/remaining-pages.js';

/** Rows drawn at first and added by each "Show more". More than this makes a page slow to draw. */
const ROW_STEP = 100;

type MoreRowsProps = {
  read: PagedRead & { isFetchingNextPage: boolean };
  /** Rows that match, among the loaded ones. */
  matching: number;
  limit: number;
  /** Rows loaded so far, for the progress line. */
  loaded: number;
  /** Rows in the whole list, or undefined while a list that is still loading cannot know. */
  total: number | undefined;
  /** True while a search or filter needs the pages that are not loaded yet. */
  filtering: boolean;
  onMore: () => void;
};

/**
 * What follows a list that is not shown in full: a button for more rows, how far a search has read,
 * and another try when a page could not be loaded. Renders nothing once every row is on the page.
 */
const MoreRows = (props: MoreRowsProps) => {
  const { read, matching, limit, loaded, total, filtering, onMore } = props;

  if (!read.hasNextPage && matching <= limit) return null;

  return (
    <div className="attest-foot-row" role="status">
      {read.isFetchNextPageError ? (
        <>
          <span>Could not load the remaining cases.</span>
          <button
            type="button"
            className="attest-mini-btn"
            onClick={() => void read.fetchNextPage()}
          >
            Try again
          </button>
        </>
      ) : (
        (matching > limit || !filtering) && (
          <button
            type="button"
            className="attest-mini-btn"
            disabled={read.isFetchingNextPage}
            onClick={onMore}
          >
            Show more cases
          </button>
        )
      )}
      <span className="attest-dim">
        {filtering && read.hasNextPage
          ? `Searched ${loaded}${total === undefined ? '' : ` of ${total}`} cases so far.`
          : total === undefined
            ? `Showing the first ${Math.min(limit, matching)}.`
            : `Showing ${Math.min(limit, matching)} of ${filtering ? matching : total}.`}
      </span>
    </div>
  );
};

export { MoreRows, ROW_STEP };
