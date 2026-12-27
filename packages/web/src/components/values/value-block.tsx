import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { JsonValue } from '@tasdiq/contracts';
import { CopyButton } from './copy-button.js';
import type { MarkedValue } from './compare-values.js';
import { copyText, readValue } from './read-value.js';

/**
 * A box that cuts a long value short and opens it in full on the page. The value never scrolls
 * inside the box, so the page keeps one scrollbar.
 */
const FoldBox = ({ label, children }: { label: string; children: ReactNode }) => {
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const measured = useRef(false);

  useLayoutEffect(() => {
    if (box.current === null || content.current === null || open) return;

    const outer = box.current;
    const inner = content.current;

    const measure = () => {
      setLong(inner.scrollHeight > outer.clientHeight + 1);

      if (measured.current || outer.clientHeight === 0) return;
      measured.current = true;
      const mark = inner.querySelector('mark');

      // A first difference below the cut would look like no difference at all. One that starts
      // above it already shows, however long it is.
      if (mark !== null && mark.getBoundingClientRect().top >= outer.getBoundingClientRect().bottom)
        setOpen(true);
    };

    // Measuring a box in a closed disclosure or far off the screen makes the browser lay it out,
    // and a long story has hundreds. The observer reports those once they are shown.
    if (outer.checkVisibility({ contentVisibilityAuto: true })) measure();

    // The width decides how text wraps, so a box is measured again whenever that changes.
    const observer = new ResizeObserver(measure);
    observer.observe(inner);

    return () => observer.disconnect();
  }, [open]);

  return (
    <div>
      <div ref={box} className="tasdiq-fold" data-open={open} data-long={long}>
        <div ref={content}>{children}</div>
      </div>
      {long && (
        <button
          type="button"
          className="tasdiq-mini-btn tasdiq-fold-btn"
          aria-expanded={open}
          aria-label={`${open ? 'Show less of' : 'Show all of'} ${label}`}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
};

/** A recorded value in the form it is easiest to read: text, a conversation, or JSON. */
const ValueContent = ({ value }: { value: JsonValue }) => {
  const shown = readValue(value);

  if (shown.kind === 'text')
    return shown.text === '' ? (
      <p className="tasdiq-dim tasdiq-text">Empty text</p>
    ) : (
      <p className="tasdiq-text">{shown.text}</p>
    );

  if (shown.kind === 'json') return <pre className="tasdiq-json">{shown.text}</pre>;

  return (
    <>
      {shown.rest !== undefined && <pre className="tasdiq-json">{shown.rest}</pre>}
      <ol className="tasdiq-msgs">
        {shown.messages.map((message, index) => (
          <li key={index}>
            <b>{message.role}</b>
            <div>
              {message.text !== '' && <p className="tasdiq-text">{message.text}</p>}
              {message.rest !== undefined && <pre className="tasdiq-json">{message.rest}</pre>}
            </div>
          </li>
        ))}
      </ol>
    </>
  );
};

/** A value next to the one it is compared with, with the parts that differ marked. */
const MarkedContent = ({ format, pieces }: MarkedValue) => {
  const content = pieces.map(({ text, differs }, index) =>
    differs ? <mark key={index}>{text}</mark> : text,
  );

  return format === 'json' ? (
    <pre className="tasdiq-json">{content}</pre>
  ) : (
    <p className="tasdiq-text">{content}</p>
  );
};

type ValueBlockProps = {
  title: string;
  value: JsonValue;
  /** The same value with its differences marked, when there is something to compare it with. */
  marked?: MarkedValue;
  /** Program output keeps its line layout, so it is monospace even though it is a string. */
  format?: 'value' | 'log';
};

/** A titled recorded value with a Copy button, cut short until somebody opens it. */
const ValueBlock = ({ title, value, marked, format = 'value' }: ValueBlockProps) => (
  <section className="tasdiq-value" aria-label={title}>
    <div className="tasdiq-value-h">
      <h3>{title}</h3>
      <CopyButton text={copyText(value)} label={title.toLowerCase()} />
    </div>
    {/* Marks can arrive after the value, and only a new box looks for the first of them. */}
    <FoldBox key={marked === undefined ? 'plain' : 'marked'} label={title.toLowerCase()}>
      {format === 'log' ? (
        <pre className="tasdiq-json">{copyText(value)}</pre>
      ) : marked === undefined || value === '' ? (
        <ValueContent value={value} />
      ) : (
        <MarkedContent {...marked} />
      )}
    </FoldBox>
  </section>
);

export { FoldBox, ValueBlock };
