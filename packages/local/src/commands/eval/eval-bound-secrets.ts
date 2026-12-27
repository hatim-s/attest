import * as Effect from 'effect/Effect';
import { recoverOrdinary } from '../agent/adapter/lifecycle-cause.js';
import { providerCredentials } from '../agent/adapter/provider-credentials.js';
import { resolveNativeAgent } from '../agent/adapter/resolve-native-agent.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

/**
 * Reads the values bound to a writer without starting it. An unresolvable binding yields none here;
 * the same failure is reported on the first turn that needs the writer.
 */
const resolveBoundSecrets = (writer: ResolvedEvalCaseInput['turnWriter'], projectRoot: string) => {
  if (writer === undefined) return Effect.succeed<readonly string[]>([]);

  if ('model' in writer) return Effect.succeed<readonly string[]>(providerCredentials());

  return recoverOrdinary(
    Effect.map(
      resolveNativeAgent(writer.agent, projectRoot),
      ({ secrets }): readonly string[] => secrets,
    ),
    () => Effect.succeed([]),
  );
};

export { resolveBoundSecrets };
