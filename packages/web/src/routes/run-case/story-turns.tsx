import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import {
  askedCorrections,
  correctionRoute,
  storyStop,
  type CaseRecord,
  type StoredStoryTurn,
} from '@tasdiq/core/records';
import { StatusMark } from '../../components/marks/status-mark.js';
import { didNotPass, VERDICT_TONES, VERDICT_WORDS } from '../../components/marks/verdict-words.js';
import { ValueBlock } from '../../components/values/value-block.js';
import { formatCount, formatDuration } from '../../lib/format.js';
import { CaseArtifacts } from './case-artifacts.js';
import { CaseExchange } from './case-exchange.js';
import { turnExchange } from './exchange.js';
import { turnAnchor, turnAtHash } from './story.js';

type Generated = NonNullable<StoredStoryTurn['generated']>;

const usageWords = ({ usage }: Generated): string[] => [
  ...(usage?.input_tokens === undefined ? [] : [formatCount(usage.input_tokens, 'input token')]),
  ...(usage?.output_tokens === undefined ? [] : [formatCount(usage.output_tokens, 'output token')]),
];

/**
 * Who wrote a generated input, with the instructions they got folded away. A writer that failed
 * wrote nothing, so then it only says whose instructions these are.
 */
const TurnWriter = ({ generated, failed }: { generated: Generated; failed: boolean }) => {
  const { writer, instructions, duration_ms } = generated;
  const [kind, name] = 'model' in writer ? ['model', writer.model] : ['agent', writer.agent_id];

  return (
    <section className="tasdiq-ev-sec tasdiq-ev-fold" aria-label="Turn writer">
      <details className="tasdiq-disc tasdiq-disc-sm">
        <summary>
          <span>
            {failed ? 'Instructions for' : 'Written by'} {kind} <code>{name}</code>
            {!failed && ' from instructions'}{' '}
            <span className="tasdiq-dim">
              {failed ? 'failed after' : 'in'}{' '}
              {[formatDuration(duration_ms), ...usageWords(generated)].join(', ')}
            </span>
          </span>
        </summary>
        <ValueBlock title="Instructions" value={instructions} />
      </details>
    </section>
  );
};

/** What a turn's checks asked the agent to correct, and where that went. */
const TurnCorrections = ({
  turn,
  next,
}: {
  turn: StoredStoryTurn;
  next: StoredStoryTurn | undefined;
}) => {
  const asked = askedCorrections(
    turn.metrics.flatMap((metric) => (metric.status === 'evaluated' ? [metric] : [])),
  );

  if (asked.length === 0) return null;

  return (
    <section className="tasdiq-ev-sec" aria-label="Corrections">
      <h3>
        Corrections{' '}
        <span className="tasdiq-dim">
          {correctionRoute(next && { ...next, written: next.generated !== undefined })}
        </span>
      </h3>
      <ul className="tasdiq-corrections">
        {asked.map(({ id, instruction, metricName, repeated }, index) => (
          <li key={index}>
            <p>{instruction}</p>
            <span className="tasdiq-dim">
              <code>{id}</code> asked by <code>{metricName}</code>
              {repeated &&
                next !== undefined &&
                '. Not sent, because an earlier one has the same id.'}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
};

/**
 * How far off the screen a turn gets ready. Its boxes can grow then, and the browser only keeps the
 * reader's place when that happens outside the screen.
 */
const READY_MARGIN_PX = 800;

/** How long a linked turn is held in place while the turns around it get their real height. */
const SETTLE_MS = 1_000;

type StoryTurnProps = {
  turn: StoredStoryTurn;
  next: StoredStoryTurn | undefined;
  record: CaseRecord;
  /** Called when somebody opens the turn from its own heading. */
  onOpen: () => void;
};

/** One turn as a disclosure: open when it did not pass, closed when it did. */
const StoryTurn = ({ turn, next, record, onOpen }: StoryTurnProps) => {
  const body = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);

  // Two long values with little in common take a while to compare, and a story can have a hundred
  // of them open. So a turn compares its values when it is first about to be read: open, and near the screen.
  useEffect(() => {
    if (seen || body.current === null) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setSeen(true);
      },
      { rootMargin: `${READY_MARGIN_PX}px 0px` },
    );

    observer.observe(body.current);

    return () => observer.disconnect();
  }, [seen]);

  // An error ends the story, so the stderr the case kept is from this turn.
  const stderr = turn.ended_by === 'output' ? undefined : record.diagnostics.stderrExcerpt;

  return (
    <details
      id={turnAnchor(turn.turn_id)}
      className="tasdiq-disc tasdiq-turn"
      open={didNotPass(turn.verdict)}
    >
      <summary
        onClick={({ currentTarget }) => {
          // The click has not toggled the turn yet.
          if (!currentTarget.closest('details')?.open) onOpen();
        }}
      >
        <h2>
          Turn {turn.turn_index} <code>{turn.turn_id}</code>
        </h2>
        <span className="tasdiq-status" data-tone={VERDICT_TONES[turn.verdict]}>
          <StatusMark tone={VERDICT_TONES[turn.verdict]} />
          {VERDICT_WORDS[turn.verdict]}
        </span>
        <span className="tasdiq-dim">{formatDuration(turn.duration_ms)}</span>
      </summary>
      <div ref={body} className="tasdiq-turn-b">
        {turn.generated !== undefined && (
          <TurnWriter generated={turn.generated} failed={turn.ended_by === 'writer_error'} />
        )}
        <CaseExchange {...turnExchange(turn, record.expectedMetrics)} compared={seen} />
        <TurnCorrections turn={turn} next={next} />
        {stderr !== undefined && stderr.trim() !== '' && (
          <div className="tasdiq-ev-sec">
            <ValueBlock
              title={turn.ended_by === 'writer_error' ? 'Turn writer stderr' : 'Agent stderr'}
              value={stderr}
              format="log"
            />
          </div>
        )}
        {turn.artifacts.length > 0 && <CaseArtifacts artifacts={turn.artifacts} />}
      </div>
    </details>
  );
};

/**
 * A story turn by turn. The list on top links to every turn, so the first one that failed is a
 * click away however many ran, and the page address can name a turn.
 */
const StoryTurns = ({
  record,
  turns,
}: {
  record: CaseRecord;
  turns: readonly StoredStoryTurn[];
}) => {
  const hash = useLocation({ select: (location) => location.hash });
  const linked = turnAtHash(turns, hash)?.turn_id;

  const stop = storyStop(turns, record.outcome === 'completed' ? undefined : record.errorMessage);

  const navigate = useNavigate();
  const openedByHand = useRef<string>(undefined);
  const release = useRef<() => void>(undefined);
  const failures = turns.filter(({ verdict }) => didNotPass(verdict)).length;

  /** Opens a turn, brings it to the top, and moves the keyboard there. */
  const show = (turnId: string) => {
    const turn = document.getElementById(turnAnchor(turnId));

    if (!(turn instanceof HTMLDetailsElement)) return;
    turn.open = true;
    turn.scrollIntoView({ block: 'start' });

    // The browser guesses the height of a turn it has not laid out, and corrects it once the turn
    // is near the screen. The turns above this one then push it away, so it is held in place until
    // they settle, the reader scrolls, or another turn is shown.
    release.current?.();
    const settling = new ResizeObserver(() => turn.scrollIntoView({ block: 'start' }));
    const letGo = () => settling.disconnect();

    release.current = letGo;
    settling.observe(turn.parentElement ?? turn);
    setTimeout(letGo, SETTLE_MS);
    window.addEventListener('wheel', letGo, { once: true, passive: true });
    window.addEventListener('touchmove', letGo, { once: true, passive: true });
    window.addEventListener('keydown', letGo, { once: true });

    turn.querySelector('summary')?.focus({ preventScroll: true });
  };

  // Covers a page opened at a turn, and Back and Forward between turns.
  useEffect(() => {
    // A turn opened from its own heading is already where the reader is looking.
    if (linked !== undefined && linked !== openedByHand.current) show(linked);
    openedByHand.current = undefined;
  }, [linked]);

  /** Names a turn opened from its heading in the address, so Back from another page opens it again. */
  const remember = (turnId: string) => {
    if (turnId === linked) return;
    openedByHand.current = turnId;
    void navigate({
      to: '.',
      hash: turnAnchor(turnId),
      replace: true,
      resetScroll: false,
      hashScrollIntoView: false,
    });
  };

  return (
    <section aria-label="Turns">
      <div className="tasdiq-turns-h">
        <h2>
          {formatCount(turns.length, 'turn')}
          {failures > 0 && `, ${failures} did not pass`}
        </h2>
        {stop !== undefined && <p>{stop}</p>}
        <nav aria-label="Turns">
          <ol className="tasdiq-turns">
            {turns.map((turn) => (
              <li key={turn.turn_index}>
                {/* The address already names this turn after a first click, so a second one has to
                    open it here. Any other click waits for the address to change: scrolling
                    earlier would spoil the position that Back returns to. */}
                <Link
                  to="."
                  hash={turnAnchor(turn.turn_id)}
                  onClick={() => {
                    if (turn.turn_id === linked) show(turn.turn_id);
                  }}
                  data-tone={VERDICT_TONES[turn.verdict]}
                >
                  <StatusMark tone={VERDICT_TONES[turn.verdict]} />
                  <span className="tasdiq-num">{turn.turn_index}</span>
                  <span className="tasdiq-turn-id">{turn.turn_id}</span>
                  <span className={didNotPass(turn.verdict) ? 'tasdiq-hot' : 'tasdiq-sr-only'}>
                    {VERDICT_WORDS[turn.verdict]}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </nav>
      </div>
      {turns.map((turn, index) => (
        <StoryTurn
          key={turn.turn_index}
          turn={turn}
          next={turns[index + 1]}
          record={record}
          onOpen={() => remember(turn.turn_id)}
        />
      ))}
    </section>
  );
};

export { StoryTurns };
