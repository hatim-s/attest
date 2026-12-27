import type { MouseEvent } from 'react';

/** Marks the one link in a row that the whole row opens. */
const ROW_LINK = { 'data-row-link': '' } as const;

/** Parts of a row that do something of their own when clicked. */
const OWN_ACTION = 'a, button, input, select, label, summary';

const rowLinkOf = (event: MouseEvent<HTMLElement>): HTMLAnchorElement | null =>
  event.target instanceof Element && event.target.closest(OWN_ACTION) === null
    ? event.currentTarget.querySelector<HTMLAnchorElement>('a[data-row-link]')
    : null;

/**
 * Makes a whole row open its link. A click anywhere is passed on to the link itself, so the router
 * handles it, and Ctrl, Cmd, Shift or the middle button open a new tab as they do on a link. A drag
 * that selected text is not a click. Keyboard users already have the link, so the row is no extra
 * tab stop.
 */
const rowLinkProps = {
  'data-row': '',
  onClick: (event: MouseEvent<HTMLElement>) => {
    const link = rowLinkOf(event);

    if (link === null || window.getSelection()?.isCollapsed === false) return;

    const { ctrlKey, metaKey, shiftKey } = event;
    link.dispatchEvent(
      new window.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        ctrlKey,
        metaKey,
        shiftKey,
      }),
    );
  },
  onMouseDown: (event: MouseEvent<HTMLElement>) => {
    // Without this, the middle button starts autoscroll on Windows.
    if (event.button === 1 && rowLinkOf(event) !== null) event.preventDefault();
  },
  onAuxClick: (event: MouseEvent<HTMLElement>) => {
    const link = event.button === 1 ? rowLinkOf(event) : null;

    if (link !== null) window.open(link.href, '_blank', 'noopener');
  },
} as const;

export { ROW_LINK, rowLinkProps };
