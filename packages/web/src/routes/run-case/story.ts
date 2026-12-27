import type { CaseRecord, StoredStoryTurn } from '@attest/core/records';

/**
 * The turns a story ran. A record from before turns were saved has none, and an older one
 * whose first turn a hook broke has an empty list: both read as one exchange.
 */
const storyTurns = ({ diagnostics }: CaseRecord): readonly StoredStoryTurn[] | undefined =>
  diagnostics.storyTurns?.length === 0 ? undefined : diagnostics.storyTurns;

/** The checks expected on one turn. The case names them `<turn index>:<metric>`. */
const expectedOnTurn = (expectedMetrics: readonly string[], { turn_index }: StoredStoryTurn) => {
  const prefix = `${turn_index}:`;

  return expectedMetrics.flatMap((name) =>
    name.startsWith(prefix) ? [name.slice(prefix.length)] : [],
  );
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

export { expectedOnTurn, storyTurns, turnAnchor, turnAtHash };
