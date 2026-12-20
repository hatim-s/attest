import * as Context from 'effect/Context';

/**
 * One registry is provided by the process composition root and shared by all run requests.
 * It lives apart from the registry file operations so the CLI root can provide it without
 * loading the store or the eval runner.
 */
class CancellationRegistry extends Context.Service<
  CancellationRegistry,
  Map<string, { controller: AbortController; token: string }>
>()('attest/CancellationRegistry') {}

export { CancellationRegistry };
