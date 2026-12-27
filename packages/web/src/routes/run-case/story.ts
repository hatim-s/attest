import { isString, type StoryCorrection } from '@attest/contracts';
import type { CaseRecord, StoredStoryTurn } from '@attest/core/records';

/**
 * How a turn's corrections reached the next one. `unsaid` is a next turn that saved no input, so
 * the record cannot tell its text from its JSON.
 */
type CorrectionRoute = 'writer' | 'text' | 'field' | 'unsaid';

type AskedCorrection = StoryCorrection & {
  metricName: string;
  /** Only the first correction with an id is sent on. */
  repeated: boolean;
};

type AskedCorrections = {
  asked: AskedCorrection[];
  /** Absent when the story ended here, so nobody received them. */
  sent: { to: StoredStoryTurn; by: CorrectionRoute } | undefined;
};

/**
 * The turns a story ran. A record from before turns were saved has none, and neither has a story
 * that broke during its first turn: both read as one exchange.
 */
const storyTurns = ({ diagnostics }: CaseRecord): readonly StoredStoryTurn[] | undefined =>
  diagnostics.storyTurns?.length === 0 ? undefined : diagnostics.storyTurns;

/**
 * A turn's number and id as the terminal writes them, to follow the word "turn". The number starts
 * at 0, and the case's metrics carry it too, as in `2:exact`.
 */
const quotedTurn = ({ turn_index, turn_id }: StoredStoryTurn) => `${turn_index} "${turn_id}"`;

/** The turn that ended the story before its plan did: one with an error, always the last to run. */
const stoppingTurn = (turns: readonly StoredStoryTurn[]): StoredStoryTurn | undefined => {
  const last = turns.at(-1);

  return last?.verdict === 'error' ? last : undefined;
};

/** The checks expected on one turn. The case names them `<turn index>:<metric>`. */
const expectedOnTurn = (expectedMetrics: readonly string[], { turn_index }: StoredStoryTurn) => {
  const prefix = `${turn_index}:`;

  return expectedMetrics.flatMap((name) =>
    name.startsWith(prefix) ? [name.slice(prefix.length)] : [],
  );
};

const correctionRoute = ({ generated, input }: StoredStoryTurn): CorrectionRoute => {
  if (generated !== undefined) return 'writer';

  if (input === undefined) return 'unsaid';

  return isString(input) ? 'text' : 'field';
};

/** The corrections a turn's checks asked for, and where the run sent them. */
const askedCorrections = (
  turn: StoredStoryTurn,
  next: StoredStoryTurn | undefined,
): AskedCorrections | undefined => {
  const seen = new Set<string>();

  const asked = turn.metrics.flatMap((metric) =>
    metric.status === 'evaluated'
      ? (metric.corrections ?? []).map(({ id, instruction }) => {
          const repeated = seen.has(id);
          seen.add(id);

          return { id, instruction, metricName: metric.metricName, repeated };
        })
      : [],
  );

  if (asked.length === 0) return undefined;

  return { asked, sent: next && { to: next, by: correctionRoute(next) } };
};

/** A turn's place in the page address. Ids can hold spaces and any other character. */
const turnAnchor = (turnId: string) => `turn-${encodeURIComponent(turnId)}`;

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** Finds the turn an address points at. The router may have decoded the address already. */
const turnAtHash = (turns: readonly StoredStoryTurn[], hash: string): StoredStoryTurn | undefined =>
  turns.find(({ turn_id }) => [hash, decoded(hash)].includes(`turn-${turn_id}`));

export {
  askedCorrections,
  expectedOnTurn,
  quotedTurn,
  stoppingTurn,
  storyTurns,
  turnAnchor,
  turnAtHash,
  type AskedCorrections,
};
