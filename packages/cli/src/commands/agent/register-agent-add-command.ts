import {
  jsonlBridgeTransportSchema,
  streamIncrementalOutputModeSchema,
  webSocketConnectionModeSchema,
  webSocketTransportSchema,
} from '@attest/contracts';
import { agentAddFlagConflicts } from '@attest/local';
import type { AgentAddFields } from '@attest/local/agent';
import { Option, type Command } from 'commander';

import { setMutationHelp } from '../../help/command-help.js';
import {
  addMutationOptions,
  collect,
  mutationRequestFields,
  outputFormat,
  type MutationCliOptions,
} from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { registerMutationAction } from '../shared/command-request.js';
import { renderCommandResult } from '../shared/command-result.js';
import { localAgent } from '../shared/local-modules.js';
import { localPrompt, requiredInput } from '../shared/required-input.js';
import { promptTransportFields } from './guided-agent-add.js';

/** Fields whose flag spelling does not camel-case to the local field name. */
type RenamedAddFields =
  | 'acknowledgementValues'
  | 'agentId'
  | 'cancellationGrace'
  | 'terminalValues'
  | 'webSocketLifecycle'
  | 'webSocketSubprotocol'
  | 'webSocketUrl';

type AddOptions = MutationCliOptions &
  Omit<AgentAddFields, RenamedAddFields> & {
    acknowledgementValue?: string[];
    replace?: boolean;
    cancelGrace?: string;
    subprotocol?: string;
    terminalValue?: string[];
    websocketLifecycle?: AgentAddFields['webSocketLifecycle'];
    websocketUrl?: string;
  };

/** Help-only hints: these WebSocket and stream flags take effect only with the flag they imply. */
const ADD_IMPLIES = new Map(
  Object.entries({
    'acknowledgement-pointer': ['websocket-url'],
    'acknowledgement-value': ['websocket-url'],
    'attempt-timeout': ['websocket-url'],
    'close-timeout': ['websocket-url'],
    'callback-artifact-url': ['callback-trigger-url'],
    'callback-port': ['callback-trigger-url'],
    'callback-public-url': ['callback-trigger-url'],
    'callback-trace-url': ['callback-trigger-url'],
    'callback-trigger-method': ['callback-trigger-url'],
    'idempotency-header': ['callback-trigger-url'],
    header: ['callback-trigger-url'],
    query: ['callback-trigger-url'],
    'connection-mode': ['websocket-url'],
    'idle-timeout': ['websocket-url'],
    'incremental-output-mode': ['incremental-output-pointer'],
    'open-timeout': ['websocket-url'],
    'ping-interval': ['websocket-url'],
    'request-id-pointer': ['websocket-url'],
    'request-template': ['websocket-url'],
    subprotocol: ['websocket-url'],
    'websocket-lifecycle': ['websocket-url'],
  }),
);

/** Publishes local's transport conflict matrix and the help-only implications per flag. */
const addOptionHelp = () => {
  const conflicts = agentAddFlagConflicts();
  const names = new Set([...Object.keys(conflicts), ...ADD_IMPLIES.keys()]);

  return Object.fromEntries(
    [...names].map((name) => [
      name,
      { conflicts: conflicts[name], implies: ADD_IMPLIES.get(name) },
    ]),
  );
};

/** Maps parsed flags to local's field names; the spread keeps every flag that already matches. */
const agentAddFields = (agentId: string, options: AddOptions) => ({
  ...options,
  acknowledgementValues: options.acknowledgementValue,
  agentId,
  cancellationGrace: options.cancelGrace,
  terminalValues: options.terminalValue,
  webSocketLifecycle: options.websocketLifecycle,
  webSocketSubprotocol: options.subprotocol,
  webSocketUrl: options.websocketUrl,
});

/** Registers `agent add`; every transport's flags map onto one local agent resource. */
const registerAgentAddCommand = (agent: Command, context: CommandContext): void => {
  const add = addMutationOptions(
    agent
      .command('add')
      .description(
        'Add one native, managed-process, streaming, WebSocket, or callback agent resource.',
      )
      .argument('[agent-id]', 'agent id'),
  )
    .option('--replace', 'replace the definition, reset omitted fields, and keep test references')
    .option('--name <name>', 'agent display name; defaults to the id')
    .option('--native-command <command>', 'native CLI command tokenized into an argv array')
    .option('--argv-json <json>', 'unambiguous CLI argv JSON array')
    .addOption(
      new Option('--io <mode>', 'command response mode (default native)').choices([
        'native',
        'text',
        'json',
      ]),
    )
    .option('--stdin <template>', 'mapped CLI stdin template')
    .option('--sandbox-json <json>', 'Vercel sandbox JSON for a native CLI agent')
    .option('--native-http <url>', 'external native-envelope HTTP endpoint')
    .option('--background-command <command>', 'run-scoped background service command')
    .option('--jsonl-command <command>', 'run-scoped correlated JSONL bridge command')
    .option('--stream-url <url>', 'external SSE or JSONL stream endpoint')
    .addOption(
      new Option('--stream-format <format>', 'stream event format').choices([
        'openai-chat',
        'ai-sdk-ui',
        'anthropic-messages',
      ]),
    )
    .option('--body <json>', 'stream request JSON template')
    .option('--websocket-url <url>', 'plain ws:// or wss:// text-JSON endpoint')
    .option('--callback-trigger-url <url>', 'callback trigger endpoint; selects callback transport')
    .addOption(
      new Option('--callback-trigger-method <method>', 'callback trigger HTTP method').choices([
        'POST',
        'PUT',
      ]),
    )
    .option('--callback-artifact-url <template>', 'GET template for {{artifact_id}}')
    .option('--callback-trace-url <template>', 'GET template for {{trace_ref}}')
    .option('--callback-public-url <url>', 'public callback receiver base URL')
    .option('--callback-port <port>', 'callback receiver listen port, or 0 for an ephemeral port')
    .option('--idempotency-header <name>', 'stable callback trigger idempotency header')
    .option('--header <name=value>', 'callback trigger header; repeatable', collect)
    .option('--query <name=value>', 'callback trigger query value; repeatable', collect)
    .addOption(new Option('--stream-framing <framing>', 'stream framing').choices(['sse', 'jsonl']))
    .addOption(
      new Option('--bridge-concurrency <mode>', 'JSONL bridge concurrency').choices(
        jsonlBridgeTransportSchema.fields.concurrency.literals,
      ),
    )
    .addOption(
      new Option('--websocket-lifecycle <lifecycle>', 'WebSocket connection lifecycle').choices(
        webSocketTransportSchema.fields.lifecycle.literals,
      ),
    )
    .addOption(
      new Option('--connection-mode <mode>', 'WebSocket request concurrency').choices(
        webSocketConnectionModeSchema.literals,
      ),
    )
    .option('--subprotocol <token>', 'one plain WebSocket subprotocol token')
    .option('--request-template <json>', 'text-JSON request template with one {{request_id}} slot')
    .option('--request-id-pointer <pointer>', 'correlated response request-id JSON Pointer')
    .option('--acknowledgement-pointer <pointer>', 'acknowledgement JSON Pointer')
    .option(
      '--acknowledgement-value <json>',
      'accepted acknowledgement JSON value; repeatable',
      collect,
    )
    .option(
      '--cwd <path>',
      'project-relative process directory. Native CLI defaults to a fresh temporary directory. Use --cwd . for the project root. Eval worker directories take precedence.',
    )
    .option('--readiness-http <url>', 'background HTTP readiness endpoint')
    .option('--readiness-tcp <host:port>', 'background TCP readiness endpoint')
    .option('--readiness-stderr <regex>', 'background stderr readiness regex')
    .option('--invoke-url <url>', 'background invocation endpoint')
    .option('--shutdown-url <url>', 'optional background graceful shutdown endpoint')
    .option('--stop-timeout <duration>', 'background TERM/grace/KILL timeout')
    .option('--cancel-grace <duration>', 'JSONL in-band cancellation grace')
    .option('--response-pointer <pointer>', 'mapped terminal result JSON Pointer')
    .option('--error-pointer <pointer>', 'mapped error JSON Pointer')
    .option('--trace-pointer <pointer>', 'mapped trace JSON Pointer')
    .option('--event-name <name>', 'SSE application event filter')
    .option('--terminal-pointer <pointer>', 'stream terminal-state JSON Pointer')
    .option('--terminal-value <json>', 'stream terminal value as JSON; repeatable', collect)
    .option('--incremental-output-pointer <pointer>', 'stream incremental output JSON Pointer')
    .addOption(
      new Option('--incremental-output-mode <mode>', 'stream accumulation mode').choices(
        streamIncrementalOutputModeSchema.literals,
      ),
    )
    .option('--env <name=variable>', 'environment secret reference', collect)
    .option('--env-literal <name=value>', 'environment setting saved as plain text', collect)
    .option('--header-env <header=source>', 'HTTP header secret reference', collect)
    .option('--timeout <duration>', 'attempt timeout such as 500ms, 60s, or 2m')
    .option('--open-timeout <duration>', 'WebSocket handshake timeout')
    .option('--idle-timeout <duration>', 'WebSocket message idle timeout')
    .option('--attempt-timeout <duration>', 'whole WebSocket attempt timeout')
    .option('--ping-interval <duration>', 'WebSocket ping interval')
    .option('--close-timeout <duration>', 'WebSocket graceful close timeout')
    .option('--trace', 'declare trace support');

  registerMutationAction(add, context, {
    command: 'agent.add',
    build: function* ([agentId], options: AddOptions, prompt) {
      const id = yield* requiredInput(
        agentId,
        { path: '<agent-id>', question: 'Agent id: ' },
        prompt,
      );

      const guided = yield* promptTransportFields(agentAddFields(id, options), prompt);

      return {
        ...mutationRequestFields('agent.add', options),
        replace: options.replace,
        agent: yield* (yield* localAgent).createAgentResource(guided),
      };
    },
    execute: function* ({ request, options, prompt }) {
      const { runAgentAddCommand } = yield* localAgent;

      const result = yield* runAgentAddCommand({
        interactive: prompt.interactive,
        project: options.project,
        prompt: localPrompt(prompt),
        request,
        workingDirectory: context.workingDirectory,
      });

      context.io.output(renderCommandResult('agent.add', outputFormat(options), result));
    },
  });

  setMutationHelp(add, {
    examples: [
      'attest agent add support --argv-json \'["node","./src/agent.mjs"]\' --timeout 60s',
      'attest agent add support --native-command "node ./src/agent.mjs" --sandbox-json \'{"kind":"vercel","files":[]}\'',
      'attest agent add support --native-http https://localhost:8787/invoke',
      'attest agent add support --background-command "node ./server.mjs" --readiness-http http://127.0.0.1:8787/ready --invoke-url http://127.0.0.1:8787/invoke',
      'attest agent add support --jsonl-command "node ./bridge.mjs" --bridge-concurrency multiplexed',
      'attest agent add support --stream-url https://example.com/events --stream-framing sse --terminal-pointer /type --terminal-value \'"result"\' --response-pointer /output',
      'attest agent add support --websocket-url wss://example.com/agent --header-env Authorization=AGENT_TOKEN --connection-mode multiplexed --response-pointer /output',
      'attest agent add async-coder --callback-trigger-url https://example.com/runs --callback-artifact-url https://example.com/artifacts/{{artifact_id}}',
      'attest agent add --from-json ./agent-add.json --output json',
    ],
    options: addOptionHelp(),
  });
};

export { registerAgentAddCommand };
