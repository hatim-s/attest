/**
 * Text from a stream that a size cap may have shortened, with the end that lost text. The field is
 * required, so a new excerpt cannot forget it: redaction needs it to find an edge that may hold
 * part of a secret.
 */
type CutText = { text: string; cut: 'start' | 'end' | undefined };

const CUT_MARKER = '[stderr truncated]';

/** Room a tail leaves for the marker and its line break, so the marked text stays in the cap. */
const CUT_MARKER_BYTES = CUT_MARKER.length + 1;

/** Shows a reader where output is missing. Call it after redaction, which reads the `cut` field. */
const markCut = ({ text, cut }: CutText): string => {
  if (cut === 'start') return `${CUT_MARKER}\n${text}`;

  return cut === 'end' ? `${text}\n${CUT_MARKER}` : text;
};

/**
 * Decodes the first bytes of a longer stream. A character split by the cut is left out: its
 * replacement character would separate the start of a secret from the edge redaction looks at.
 */
const decodeHead = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, { stream: true });

export { CUT_MARKER_BYTES, decodeHead, markCut, type CutText };
