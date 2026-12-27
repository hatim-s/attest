import { isAgentErrorResponse, type TestCase, type AgentRequest } from '@tasdiq/contracts';
import type { CaseExecution } from '../eval/types.js';

import type { MetricContext } from './metric-evaluation.js';

/** The execution fields metrics read, picked per outcome so a completed view keeps its response. */
type CaseExecutionView =
  | Pick<Extract<CaseExecution, { outcome: 'completed' }>, 'outcome' | 'response' | 'trace'>
  | Pick<Exclude<CaseExecution, { outcome: 'completed' }>, 'outcome'>;

/** Maps the runner's terminal case shape to the narrow context every metric consumes. */
const caseExecutionToMetricContext = (
  caseDefinition: TestCase,
  execution: CaseExecutionView & { request?: AgentRequest | null },
): MetricContext => {
  if (execution.outcome !== 'completed') {
    return { caseDefinition, execution: { outcome: execution.outcome, trace: null } };
  }

  const trace = execution.trace ?? null;

  if (isAgentErrorResponse(execution.response)) {
    return { caseDefinition, execution: { outcome: 'agent_error', trace } };
  }

  const story = execution.request?.story;

  return {
    caseDefinition,
    execution: {
      outcome: 'completed',
      story:
        story === undefined
          ? undefined
          : { turn_id: story.turn_id, turn_index: story.turn_index, history: story.history },
      output: execution.response.output,
      trace,
      artifacts: [...(execution.response.artifacts ?? [])],
    },
  };
};

export { caseExecutionToMetricContext, type CaseExecutionView };
