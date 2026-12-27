import { isString, type JsonValue, type StoryCorrection } from '@attest/contracts';
import type { StoredStoryTurn } from '../store/internal/record-schema.js';
import type { CaseVerdict } from '../store/types.js';

type TurnName = Pick<StoredStoryTurn, 'turn_id' | 'turn_index'>;

/** What says how a turn ended. A stored turn and a turn of `show case` both have it. */
type TurnEnd = TurnName & {
  verdict: CaseVerdict;
  ended_by: StoredStoryTurn['ended_by'];
  error?: { code?: string };
  metrics: readonly { status: 'evaluated' | 'error' }[];
};

type CorrectingMetric = { metricName: string; corrections?: readonly StoryCorrection[] };

type AskedCorrection = StoryCorrection & {
  metricName: string;
  /** Only the first correction with an id is sent on. */
  repeated: boolean;
};

/**
 * A turn's number and id, to follow the word "turn". The number starts at 0, and the case's
 * metrics carry it too, as in `2:exact`.
 */
const quotedTurn = ({ turn_index, turn_id }: TurnName): string => `${turn_index} "${turn_id}"`;

const whyTurnBroke = ({ ended_by, error, metrics }: TurnEnd): string | undefined => {
  if (error?.code === 'cancelled') return 'the run ended first';

  switch (ended_by) {
    case 'agent_error':
      return 'the agent failed';
    case 'writer_error':
      return 'the turn writer failed';
    case 'hook_error':
      return 'a hook failed';
    case 'output':
      return metrics.length === 0 || metrics.some(({ status }) => status === 'error')
        ? 'a check could not run'
        : undefined;
  }
};

/**
 * Says at which turn a story stopped before its plan did, and why. Absent when it ran to its end.
 * A turn with an error always ends its story. A run that was interrupted between turns left a last
 * turn without one, and then the case's own error is the reason.
 */
const storyStop = (
  turns: readonly TurnEnd[],
  caseError: string | undefined,
): string | undefined => {
  const last = turns.at(-1);

  if (last === undefined) return undefined;

  if (last.verdict === 'error') {
    const why = whyTurnBroke(last);

    return `The story stopped at turn ${quotedTurn(last)}${why === undefined ? '' : `, because ${why}`}. Any turns planned after it did not run.`;
  }

  return caseError === undefined
    ? undefined
    : `The story stopped after turn ${quotedTurn(last)}. ${caseError}`;
};

/** Lists the corrections a turn's checks asked for, in the order the run reads them. */
const askedCorrections = (metrics: readonly CorrectingMetric[]): AskedCorrection[] => {
  const seen = new Set<string>();

  return metrics.flatMap(({ metricName, corrections = [] }) =>
    corrections.map(({ id, instruction }) => {
      const repeated = seen.has(id);
      seen.add(id);

      return { id, instruction, metricName, repeated };
    }),
  );
};

/** Says in one sentence where a turn's corrections went, or why they went nowhere. */
const correctionRoute = (
  next: (TurnName & { input?: JsonValue; written: boolean }) | undefined,
): string => {
  if (next === undefined) return 'Not sent, because no later turn ran.';
  const turn = `turn ${quotedTurn(next)}`;

  if (next.written) return `Sent to the writer of ${turn}.`;

  // Without the input, the record cannot tell a text turn from a JSON one.
  if (next.input === undefined) return `Sent to ${turn}, which saved no input to show them in.`;

  return isString(next.input)
    ? `Added to the input text of ${turn}.`
    : `Sent to ${turn} in story.corrections, with its input unchanged.`;
};

export { askedCorrections, correctionRoute, quotedTurn, storyStop, type AskedCorrection };
