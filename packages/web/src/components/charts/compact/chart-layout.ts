import {
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react';

/** Measure the chart's own column so SVG units remain CSS pixels after resizing. */
function useChartWidth() {
  const ref = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(375);
  useLayoutEffect(() => {
    const element = ref.current;

    if (!element) return;
    const measure = () => setWidth(Math.max(1, element.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => observer.disconnect();
  }, []);

  return { ref, width };
}

/** Resolve each candidate independently, ignoring interaction state from removed records. */
function resolveActive<T>(
  records: readonly T[],
  identity: (record: T) => string,
  candidates: readonly (string | null | undefined)[],
) {
  for (const candidate of candidates) {
    const record = records.find((item) => identity(item) === candidate);

    if (record) return record;
  }

  return undefined;
}

/** Both charts label calendar days in UTC, the zone the backend buckets activity in. */
function calendarDate(timestamp: number) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

/** Inspection survives Tab to the associated action, but ends on departure or new controlled data. */
function useInspection(
  selection: string | undefined,
  windowKey: string,
  identities: readonly string[],
) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);

  const [inspection, setInspection] = useState<{
    id: string;
    selection: string | undefined;
    windowKey: string;
  }>();

  useLayoutEffect(() => setInspection(undefined), [selection, windowKey]);

  useLayoutEffect(() => {
    if (inspection && !identities.includes(inspection.id)) setInspection(undefined);
  }, [identities, inspection]);

  const id =
    inspection?.selection === selection && inspection?.windowKey === windowKey
      ? inspection?.id
      : undefined;

  const inspect = (id: string) => setInspection({ id, selection, windowKey });

  const onBlur = (event: FocusEvent<HTMLElement>) => {
    // Window deactivation can emit blur while the chooser still owns document focus.
    if (event.relatedTarget === null && event.currentTarget.contains(document.activeElement))
      return;

    if (
      !(event.relatedTarget instanceof Node) ||
      !event.currentTarget.contains(event.relatedTarget)
    )
      setInspection(undefined);
  };

  const clearHover = () => setHovered(null);

  return {
    hovered,
    focused,
    setHovered,
    clearHover,
    onBlur,
    // Transient input updates the readout without changing the action target.
    readoutCandidates: [hovered, focused, id, selection],
    actionCandidates: [id, selection],
    chooserProps: (action: string | undefined) => ({
      value: action ?? '',
      onFocus: () => {
        // During a density transition, keep the mark that owned focus if it is selectable.
        const next = focused !== null && identities.includes(focused) ? focused : action;

        if (next !== undefined) inspect(next);
      },
      onChange: (event: ChangeEvent<HTMLSelectElement>) => {
        clearHover();
        inspect(event.target.value);
      },
    }),
    actionProps: (action: string | undefined) => ({
      onPointerDown: focusChartAction,
      onMouseDown: focusChartAction,
      onFocus: () => {
        if (action !== undefined) inspect(action);
      },
    }),
    markProps: (mark: string, trackHover = true) => ({
      onMouseEnter: trackHover ? () => setHovered(mark) : undefined,
      onMouseLeave: clearHover,
      onFocus: () => setFocused(mark),
      onBlur: () => setFocused(null),
    }),
  };
}

/** Focus before browser click defaults can blur a chooser without identifying the action.
 * Cancel only the press default; the following native link click remains untouched. */
function focusChartAction(event: MouseEvent<HTMLElement> | PointerEvent<HTMLElement>) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.focus({ preventScroll: true });
}

/** Keep owned mark focus reachable when resizing replaces sparse tab stops with a chooser. */
function useDenseFocus(dense: boolean, ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const section = ref.current;

    if (dense && section?.querySelector('svg')?.contains(document.activeElement))
      section.querySelector('select')?.focus({ preventScroll: true });
  }, [dense, ref]);
}

/** Partition bounded native hit squares by nearest mark. Equal coordinates belong to the first
 * identity; the chooser keeps every collision reachable without moving any data point. */
function nativeHitRegions(centers: readonly { x: number; y: number }[]) {
  return centers.map((center, index) => {
    let polygon = [
      { x: center.x - 24, y: center.y - 24 },
      { x: center.x + 24, y: center.y - 24 },
      { x: center.x + 24, y: center.y + 24 },
      { x: center.x - 24, y: center.y + 24 },
    ];

    for (const [otherIndex, other] of centers.entries()) {
      if (index === otherIndex) continue;

      const dx = other.x - center.x,
        dy = other.y - center.y;

      if (dx === 0 && dy === 0) {
        if (otherIndex < index) return '';
        continue;
      }

      const boundary = (other.x ** 2 + other.y ** 2 - center.x ** 2 - center.y ** 2) / 2;
      const distance = (point: { x: number; y: number }) => point.x * dx + point.y * dy - boundary;
      const clipped: typeof polygon = [];

      for (const [i, start] of polygon.entries()) {
        const end = polygon[(i + 1) % polygon.length]!;

        const a = distance(start),
          b = distance(end);

        if (a <= 0) clipped.push(start);

        if (a <= 0 !== b <= 0) {
          const t = a / (a - b);
          clipped.push({ x: start.x + t * (end.x - start.x), y: start.y + t * (end.y - start.y) });
        }
      }

      polygon = clipped;

      if (!polygon.length) break;
    }

    return polygon.length ? `M${polygon.map(({ x, y }) => `${x},${y}`).join(' L')} Z` : '';
  });
}

/** Convert pointer coordinates into the responsive SVG's unchanged coordinate space. */
function plotPointer(event: MouseEvent<SVGSVGElement>, width: number, height: number) {
  const bounds = event.currentTarget.getBoundingClientRect();

  return {
    x: ((event.clientX - bounds.left) * width) / bounds.width,
    y: ((event.clientY - bounds.top) * height) / bounds.height,
  };
}

/** Bound long identities only on the axis; all actions and readouts retain the full ID. */
function axisIdentity(id: string) {
  return id.length > 12 ? `${id.slice(0, 5)}…${id.slice(-5)}` : id;
}

/** Include milliseconds so adjacent same-day runs remain distinguishable. */
function calendarTime(timestamp: number) {
  return `${new Date(timestamp).toISOString().replace('T', ' ').slice(0, -1)} UTC`;
}

export {
  useChartWidth,
  useDenseFocus,
  nativeHitRegions,
  resolveActive,
  calendarDate,
  calendarTime,
  useInspection,
  plotPointer,
  axisIdentity,
};
