import { AGENT_PROTOCOL } from '@tasdiq/contracts';
import { delimiter, isAbsolute, join } from 'node:path';

type InvocationEnvironment = Record<string, string> & {
  PATH: string;
  HOME: string;
  TMPDIR: string;
  LC_ALL: string;
  TASDIQ_RUN_ID: string;
  TASDIQ_CASE_ID: string;
  TASDIQ_PROTOCOL: typeof AGENT_PROTOCOL;
};

/** Removes relative and empty search entries so executable lookup cannot escape the opted-in host path. */
const resolveSafePath = (parentPath: string | undefined): string => {
  return (parentPath ?? '')
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .join(delimiter);
};

/**
 * Resolves the isolated CLI environment required by docs/specs/agent-contract.md. Credentials and
 * temporary state default beneath the attempt directory; only explicit allowlisting can replace them.
 */
const resolveInvocationEnv = (
  allowlist: readonly string[],
  parentEnv: NodeJS.ProcessEnv,
  tasdiq: { runId: string; caseId: string },
  attemptDirectory: string,
): InvocationEnvironment => {
  const environment: InvocationEnvironment = {
    PATH: resolveSafePath(parentEnv.PATH),
    HOME: join(attemptDirectory, 'home'),
    TMPDIR: join(attemptDirectory, 'tmp'),
    LC_ALL: 'C',
    TASDIQ_RUN_ID: tasdiq.runId,
    TASDIQ_CASE_ID: tasdiq.caseId,
    TASDIQ_PROTOCOL: AGENT_PROTOCOL,
  };

  for (const key of allowlist) {
    const value = parentEnv[key];

    if (value !== undefined) environment[key] = value;
  }

  environment.TASDIQ_RUN_ID = tasdiq.runId;
  environment.TASDIQ_CASE_ID = tasdiq.caseId;
  environment.TASDIQ_PROTOCOL = AGENT_PROTOCOL;

  return environment;
};

export { resolveInvocationEnv };
