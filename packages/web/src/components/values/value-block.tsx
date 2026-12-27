import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { JsonValue } from '@attest/contracts';
import { CopyButton } from './copy-button.js';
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

  useLayoutEffect(() => {
    if (box.current === null || content.current === null || open) return;

    const outer = box.current;
    const inner = content.current;
    const measure = () => setLong(inner.scrollHeight > outer.clientHeight + 1);
    measure();

    // The width decides how text wraps, and a box inside a closed disclosure has no size yet.
    const observer = new ResizeObserver(measure);
    observer.observe(inner);

    return () => observer.disconnect();
  }, [open]);

  return (
    <div>
      <div ref={box} className="attest-fold" data-open={open} data-long={long}>
        <div ref={content}>{children}</div>
      </div>
      {long && (
        <button
          type="button"
          className="attest-mini-btn attest-fold-btn"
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
      <p className="attest-dim attest-text">Empty text</p>
    ) : (
      <p className="attest-text">{shown.text}</p>
    );

  if (shown.kind === 'json') return <pre className="attest-json">{shown.text}</pre>;

  return (
    <>
      {shown.rest !== undefined && <pre className="attest-json">{shown.rest}</pre>}
      <ol className="attest-msgs">
        {shown.messages.map((message, index) => (
          <li key={index}>
            <b>{message.role}</b>
            <div>
              {message.text !== '' && <p className="attest-text">{message.text}</p>}
              {message.rest !== undefined && <pre className="attest-json">{message.rest}</pre>}
            </div>
          </li>
        ))}
      </ol>
    </>
  );
};

type ValueBlockProps = {
  title: string;
  value: JsonValue;
  /** Program output keeps its line layout, so it is monospace even though it is a string. */
  format?: 'value' | 'log';
};

/** A titled recorded value with a Copy button, cut short until somebody opens it. */
const ValueBlock = ({ title, value, format = 'value' }: ValueBlockProps) => (
  <section className="attest-value" aria-label={title}>
    <div className="attest-value-h">
      <h3>{title}</h3>
      <CopyButton text={copyText(value)} label={title.toLowerCase()} />
    </div>
    <FoldBox label={title.toLowerCase()}>
      {format === 'log' ? (
        <pre className="attest-json">{copyText(value)}</pre>
      ) : (
        <ValueContent value={value} />
      )}
    </FoldBox>
  </section>
);

export { FoldBox, ValueBlock };
