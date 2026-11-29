/** Cursor pages start without a token. The server supplies each subsequent token. */
const cursorPagination = {
  initialPageParam: undefined,
  getNextPageParam: (page: { nextCursor?: string | undefined }) => page.nextCursor,
};

type CursorContext = { pageParam: string | undefined; signal: AbortSignal };

export { cursorPagination, type CursorContext };
