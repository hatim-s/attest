import { useEffect } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import type { CaseRecord, StoredStoryTurn } from '@attest/core/records';
import { StatusMark } from '../../components/marks/status-mark.js';
import { didNotPass, VERDICT_TONES, VERDICT_WORDS } from '../../components/marks/verdict-words.js';
import { ValueBlock } from '../../components/values/value-block.js';
import { formatCount, formatDuration } from '../../lib/format.js';
import { CaseArtifacts } from './case-artifacts.js';
import { CaseExchange } from './case-exchange.js';
import { turnExchange } from './exchange.js';
import {
  askedCorrections,
  quotedTurn,
  stoppingTurn,
  turnAnchor,
  turnAtHash,
  type AskedCorrections,
} from './story.js';

type Generated = NonNullable<StoredStoryTurn['generated']>;

const usageWords = ({ usage }: Generated): string[] => [
  ...(usage?.input_tokens === undefined ? [] : [formatCount(usage.input_tokens, 'input token')]),
  ...(usage?.output_tokens === undefined ? [] : [formatCount(usage.output_tokens, 'output token')]),
];

/** Who wrote a generated input, with the instructions they got folded away. */
const TurnWriter = ({ generated }: { generated: Generated }) => {
  const { writer, instructions, duration_ms } = generated;
  const [kind, name] = 'model' in writer ? ['model', writer.model] : ['agent', writer.agent_id];

  return (
    <section className="attest-ev-sec attest-ev-fold" aria-label="Turn writer">
      <details className="attest-disc attest-disc-sm">
        <summary>
          <span>
            Written by {kind} <code>{name}</code> from instructions{' '}
            <span className="attest-dim">
              in {[formatDuration(duration_ms), ...usageWords(generated)].join(', ')}
            </span>
          </span>
        </summary>
        <ValueBlock title="Instructions" value={instructions} />
      </details>
    </section>
  );
};

/** One sentence on where a turn's corrections went. */
const routeWords = (sent: AskedCorrections['sent']): string => {
  if (sent === undefined) return 'Not sent, because no later turn ran.';
  const turn = `turn ${quotedTurn(sent.to)}`;

  switch (sent.by) {
    case 'writer':
      return `Sent to the writer of ${turn}.`;
    case 'text':
      return `Added to the input text of ${turn}.`;
    case 'field':
      return `Sent to ${turn} in story.corrections, with its input unchanged.`;
    case 'unsaid':
      return `Sent to ${turn}, which saved no input to show them in.`;
  }
};

/** What a turn's checks asked the agent to correct. */
const TurnCorrections = ({ asked, sent }: AskedCorrections) => (
  <section className="attest-ev-sec" aria-label="Corrections">
    <h3>
      Corrections <span className="attest-dim">{routeWords(sent)}</span>
    </h3>
    <ul className="attest-corrections">
      {asked.map(({ id, instruction, metricName, repeated }, index) => (
        <li key={index}>
          <p>{instruction}</p>
          <span className="attest-dim">
            <code>{id}</code> asked by <code>{metricName}</code>
            {repeated &&
              sent !== undefined &&
              '. Not sent, because an earlier one has the same id.'}
          </span>
        </li>
      ))}
    </ul>
  </section>
);

type StoryTurnProps = {
  turn: StoredStoryTurn;
  next: StoredStoryTurn | undefined;
  record: CaseRecord;
};

/** One turn as a disclosure: open when it did not pass, closed when it did. */
const StoryTurn = ({ turn, next, record }: StoryTurnProps) => {
  const corrections = askedCorrections(turn, next);

  // An error ends the story, so the stderr the case kept is from this turn.
  const stderr = turn.ended_by === 'output' ? undefined : record.diagnostics.stderrExcerpt;

  return (
    <details
      id={turnAnchor(turn.turn_id)}
      className="attest-disc attest-turn"
      open={didNotPass(turn.verdict)}
    >
      <summary>
        <h2>
          Turn {turn.turn_index} <code>{turn.turn_id}</code>
        </h2>
        <span className="attest-status" data-tone={VERDICT_TONES[turn.verdict]}>
          <StatusMark tone={VERDICT_TONES[turn.verdict]} />
          {VERDICT_WORDS[turn.verdict]}
        </span>
        <span className="attest-dim">{formatDuration(turn.duration_ms)}</span>
      </summary>
      <div className="attest-turn-b">
        {turn.generated !== undefined && <TurnWriter generated={turn.generated} />}
        <CaseExchange {...turnExchange(turn, record.expectedMetrics)} />
        {corrections !== undefined && <TurnCorrections {...corrections} />}
        {stderr !== undefined && stderr.trim() !== '' && (
          <div className="attest-ev-sec">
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
  const stopped = stoppingTurn(turns);
  const failures = turns.filter(({ verdict }) => didNotPass(verdict)).length;

  /** Opens a turn, brings it to the top, and moves the keyboard there. */
  const show = (turnId: string) => {
    const turn = document.getElementById(turnAnchor(turnId));

    if (!(turn instanceof HTMLDetailsElement)) return;
    turn.open = true;
    turn.scrollIntoView({ block: 'start' });
    turn.querySelector('summary')?.focus({ preventScroll: true });
  };

  // Covers a page opened at a turn, and Back and Forward between turns.
  useEffect(() => {
    if (linked !== undefined) show(linked);
  }, [linked]);

  return (
    <section aria-label="Turns">
      <div className="attest-turns-h">
        <h2>
          {formatCount(turns.length, 'turn')}
          {failures > 0 && `, ${failures} did not pass`}
        </h2>
        {stopped !== undefined && (
          <p>
            The story stopped at turn {quotedTurn(stopped)}. Any turns planned after it did not run.
          </p>
        )}
        <nav aria-label="Turns">
          <ol className="attest-turns">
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
                  <span className="attest-num">{turn.turn_index}</span>
                  <span className="attest-turn-id">{turn.turn_id}</span>
                  <span className={didNotPass(turn.verdict) ? 'attest-hot' : 'attest-sr-only'}>
                    {VERDICT_WORDS[turn.verdict]}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </nav>
      </div>
      {turns.map((turn, index) => (
        <StoryTurn key={turn.turn_index} turn={turn} next={turns[index + 1]} record={record} />
      ))}
    </section>
  );
};

export { StoryTurns };
