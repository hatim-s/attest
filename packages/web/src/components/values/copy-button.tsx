import { useEffect, useState } from 'react';

const COPY_WORDS = { idle: 'Copy', copied: 'Copied', failed: 'Copy failed' } as const;

/** Copies recorded text and says whether that worked. `label` names the value for a screen reader. */
const CopyButton = ({ text, label }: { text: string; label: string }) => {
  const [state, setState] = useState<keyof typeof COPY_WORDS>('idle');

  useEffect(() => {
    if (state === 'idle') return;

    const timer = setTimeout(() => setState('idle'), 2_000);

    return () => clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  };

  return (
    <button
      type="button"
      className="tasdiq-mini-btn"
      aria-label={state === 'idle' ? `Copy ${label}` : undefined}
      onClick={() => void copy()}
    >
      <span aria-live="polite">{COPY_WORDS[state]}</span>
    </button>
  );
};

export { CopyButton };
