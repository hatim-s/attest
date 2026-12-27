import * as Effect from 'effect/Effect';
import { isJsonObject } from '@attest/contracts';
import { LocalError } from '@attest/local';
import type { CurlImportFields } from '@attest/local/agent';

import { AttestCliError } from '../../errors/cli-error.js';
import {
  promptChoice,
  promptDefault,
  promptList,
  promptOptional,
  promptRequired,
} from './agent-prompts.js';
import { localAgent } from '../shared/local-modules.js';
import type { PromptContext } from '../shared/required-input.js';
import { toTerminalLine } from '../shared/terminal-text.js';

type CurlFlags = Omit<CurlImportFields, 'responsePointer'> & { responsePointer?: string };

/** Most credential bindings a guided import asks for before handing the source to the parser. */
const MAX_CREDENTIAL_PROMPTS = 32;

/** Asks for an environment variable for every captured credential that still lacks one. */
const promptCredentialBindings = Effect.fn('promptCredentialBindings')(function* (
  fields: CurlFlags,
  curlSource: string,
  context: PromptContext,
): Effect.fn.Return<CurlFlags, AttestCliError | LocalError> {
  const { findUnboundCurlCredential } = yield* localAgent;
  let headerEnv = [...(fields.headerEnv ?? [])];
  let queryEnv = [...(fields.queryEnv ?? [])];

  // Reparse after each binding; the captured value is never copied into a prompt.
  for (let asked = 0; asked < MAX_CREDENTIAL_PROMPTS; asked += 1) {
    const credential = yield* findUnboundCurlCredential(curlSource, {
      allowLiteral: fields.allowLiteral,
      headerEnv,
      queryEnv,
    });

    if (credential === undefined) break;
    const flag = credential.kind === 'header' ? '--header-env' : '--query-env';
    const label = credential.kind === 'header' ? 'Header' : 'Query';
    const shownName = toTerminalLine(credential.name);

    const keep = credential.literalAllowed
      ? ` (not a secret? stop and pass --allow-literal ${shownName})`
      : '';

    const environment = yield* promptRequired(
      context,
      flag,
      `${label} ${shownName} environment variable${keep}`,
    );

    const binding = `${credential.name}=${environment}`;

    if (credential.kind === 'header') headerEnv = [...headerEnv, binding];
    else queryEnv = [...queryEnv, binding];
  }

  return { ...fields, headerEnv, queryEnv };
});

/** Asks how the polling submission reports its job and where to poll for status. */
const promptPollingFields = Effect.fn('promptPollingFields')(function* (
  fields: CurlFlags,
  context: PromptContext,
): Effect.fn.Return<CurlFlags, AttestCliError | LocalError> {
  const polling: CurlFlags = {
    ...fields,
    pollJobIdPointer: yield* promptDefault(context, {
      value: fields.pollJobIdPointer,
      question: 'Submission job id JSON Pointer',
      fallback: '/job_id',
    }),
  };

  if (fields.pollStatusUrlPointer === undefined && fields.pollStatusUrlTemplate === undefined) {
    const statusSource = yield* promptChoice(context, {
      question: 'Status URL source',
      choices: ['pointer', 'template'],
      fallback: 'pointer',
      path: 'status-url-source',
    });

    if (statusSource === 'pointer') {
      polling.pollStatusUrlPointer = yield* promptDefault(context, {
        question: 'Submission status URL JSON Pointer',
        fallback: '/status_url',
      });
    } else {
      polling.pollStatusUrlTemplate = yield* promptRequired(
        context,
        '--poll-status-url-template',
        'Same-origin status URL template with {{job_id}}',
      );
    }
  }

  polling.pollStatusPointer = yield* promptDefault(context, {
    value: fields.pollStatusPointer,
    question: 'Polling status JSON Pointer',
    fallback: '/status',
  });
  polling.pollSuccess = fields.pollSuccess ??
    (yield* promptList(context, 'Polling success JSON values, comma-separated ["done"]: ')) ?? [
      '"done"',
    ];
  polling.pollFailure = fields.pollFailure ??
    (yield* promptList(context, 'Polling failure JSON values, comma-separated ["failed"]: ')) ?? [
      '"failed"',
    ];
  polling.pollMinimumInterval = yield* promptDefault(context, {
    value: fields.pollMinimumInterval,
    question: 'Minimum polling interval',
    fallback: '1s',
  });
  polling.pollMaximumInterval = yield* promptDefault(context, {
    value: fields.pollMaximumInterval,
    question: 'Maximum polling interval',
    fallback: '5s',
  });
  polling.idempotencyHeader = yield* promptOptional(
    fields.idempotencyHeader,
    'Submission idempotency header',
    context,
  );

  return polling;
});

/**
 * Completes a cURL import interactively: credential bindings, body mappings, response pointers,
 * and the polling shape. Returns the flags unchanged outside an interactive terminal.
 */
const promptCurlImportFields = Effect.fn('promptCurlImportFields')(function* (
  fields: CurlFlags,
  curlSource: string,
  context: PromptContext,
): Effect.fn.Return<CurlImportFields, AttestCliError | LocalError> {
  if (!context.interactive) {
    return { ...fields, responsePointer: fields.responsePointer ?? '/answer' };
  }

  let guided = yield* promptCredentialBindings(fields, curlSource, context);

  if (fields.mapBody === undefined) {
    guided.mapBody = yield* promptList(
      context,
      'Body mappings TARGET_POINTER=INPUT_POINTER, comma-separated [none]: ',
    );
  }

  if (fields.streamFormat !== undefined) return { ...guided, responsePointer: '' };

  guided.errorPointer = yield* promptOptional(fields.errorPointer, 'Error JSON Pointer', context);
  guided.tracePointer = yield* promptOptional(fields.tracePointer, 'Trace JSON Pointer', context);
  guided.remoteJobIdPointer = yield* promptOptional(
    fields.remoteJobIdPointer,
    'Remote job id JSON Pointer',
    context,
  );

  const { pollingFlagsPresent } = yield* localAgent;

  const transport = pollingFlagsPresent(fields)
    ? 'polling'
    : yield* promptChoice(context, {
        question: 'Transport',
        choices: ['direct', 'polling'],
        fallback: 'direct',
        path: 'transport',
      });

  if (transport === 'polling') guided = yield* promptPollingFields(guided, context);

  return {
    ...guided,
    responsePointer: yield* promptDefault(context, {
      value: fields.responsePointer,
      question: 'Response JSON Pointer',
      fallback: '/answer',
    }),
  };
});

/**
 * True when an import failed on a body mapping the user can re-enter. The caller passes local's
 * mapping diagnostics, since this check runs after the agent adapter has loaded.
 */
const isCurlMappingError = (
  cause: unknown,
  mappingDiagnostics: ReadonlySet<string>,
): cause is LocalError => {
  if (!(cause instanceof LocalError)) return false;
  const details = cause.details;

  if (!isJsonObject(details)) return false;
  const diagnostics = details.diagnostics;

  return (
    Array.isArray(diagnostics) &&
    diagnostics.some(
      (diagnostic): diagnostic is string =>
        typeof diagnostic === 'string' && mappingDiagnostics.has(diagnostic),
    )
  );
};

/** Asks for replacement body mappings after an import rejected the previous ones. */
const promptBodyMappings = Effect.fn('promptBodyMappings')(function* (context: PromptContext) {
  return yield* promptList(
    context,
    'Body mapping was invalid. Re-enter TARGET_POINTER=INPUT_POINTER values [none]: ',
  );
});

export { isCurlMappingError, promptBodyMappings, promptCurlImportFields, type CurlFlags };
