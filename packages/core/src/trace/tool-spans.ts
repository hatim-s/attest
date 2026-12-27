import { isString, type Span } from '@tasdiq/contracts';

/** Orders spans by start instant, keeping document order for equal or unparseable timestamps. */
const orderSpans = (spans: readonly Span[]): Span[] =>
  spans
    .map((span, index) => ({ span, index, startedAt: Date.parse(span.start_time) }))
    .sort((left, right) => {
      const difference = left.startedAt - right.startedAt;

      return difference === 0 || Number.isNaN(difference) ? left.index - right.index : difference;
    })
    .map(({ span }) => span);

/** Lists the tool calls of a trace in the order they started. */
const listToolSpans = (spans: readonly Span[]): Span[] =>
  orderSpans(spans.filter(({ kind }) => kind === 'tool'));

/** Uses the OTel semantic tool name when present and falls back to the human span name. */
const toolName = (span: Span): string => {
  const semanticName = span.attributes?.['gen_ai.tool.name'];

  return isString(semanticName) ? semanticName : span.name;
};

export { listToolSpans, orderSpans, toolName };
