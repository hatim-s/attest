import {
  cliStdoutSchema,
  streamFormatSchema,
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
  HELP_OPTION,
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

/** Most people who pass a bare URL have a JSON API, which only the import can map. */
const URL_HINT =
  'For a JSON API, save one request as a cURL file and run `attest agent import request.curl --as <agent-id> --map-body /question=`. For a URL that speaks the Attest agent protocol, pass --native-http.';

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
    'stream-format': ['stream-url', 'body'],
    body: ['stream-url'],
    stdout: ['argv-json', 'native-command'],
    stdin: ['stdout'],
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
  const add = agent
    .command('add')
    .description(
      'Connect a text or JSON command, native agent, managed process, stream, WebSocket, or callback.',
    )
    .argument('[agent-id]', 'agent id')
    .optionsGroup('Choose one transport. For any other JSON API, use `attest agent import`:')
    .option('--argv-json <json>', `command to run, as a JSON array: '["python3","bot.py"]'`)
    .option(
      '--native-command <command>',
      'command to run, as one string that Attest splits into words',
    )
    .option(
      '--native-http <url>',
      'URL that already speaks the Attest agent protocol; for any other JSON API use `attest agent import`',
    )
    .option(
      '--background-command <command>',
      'command that starts an HTTP server; Attest starts it once per run and stops it at the end',
    )
    .option(
      '--jsonl-command <command>',
      'command that stays open for the whole run and takes one JSON request per line',
    )
    .option('--stream-url <url>', 'external SSE or JSONL stream endpoint')
    .option('--websocket-url <url>', 'plain ws:// or wss:// text-JSON endpoint')
    .option('--callback-trigger-url <url>', 'callback trigger endpoint; selects callback transport')
    .optionsGroup('Running a command:')
    .addOption(
      new Option(
        '--stdout <mode>',
        'what the command prints: a reply in the Attest agent protocol (native, the default), plain text, or JSON',
      ).choices(cliStdoutSchema.literals),
    )
    .option(
      '--stdin <template>',
      'text or JSON to send on stdin (default: the case input, unless --argv-json uses it)',
    )
    .option(
      '--cwd <path>',
      'project-relative process directory. Defaults to the project root. Eval worker directories take precedence for foreground agents.',
    )
    .option('--fresh-cwd', 'start each attempt in a new empty folder')
    .option('--sandbox-json <json>', 'Vercel sandbox JSON for a native CLI agent')
    .optionsGroup('Environment and secrets:')
    .option('--env <name=variable>', 'environment secret reference', collect)
    .option('--env-literal <name=value>', 'environment setting saved as plain text', collect)
    .option('--header-env <header=source>', 'HTTP header secret reference', collect)
    .optionsGroup('Reading the reply:')
    .option(
      '--response-pointer <pointer>',
      'field of the reply that holds the answer (default /output, or the whole reply with --stdout json)',
    )
    .option('--error-pointer <pointer>', 'mapped error JSON Pointer')
    .option('--trace-pointer <pointer>', 'mapped trace JSON Pointer')
    .option('--trace', 'declare trace support')
    .optionsGroup('Streams:')
    .addOption(
      new Option('--stream-format <format>', 'stream event format').choices(
        streamFormatSchema.literals,
      ),
    )
    .option('--body <json>', 'JSON to send; {{input}} is the case input')
    .addOption(new Option('--stream-framing <framing>', 'stream framing').choices(['sse', 'jsonl']))
    .option('--event-name <name>', 'SSE application event filter')
    .option('--terminal-pointer <pointer>', 'stream terminal-state JSON Pointer')
    .option('--terminal-value <json>', 'stream terminal value as JSON; repeatable', collect)
    .option('--incremental-output-pointer <pointer>', 'stream incremental output JSON Pointer')
    .addOption(
      new Option('--incremental-output-mode <mode>', 'stream accumulation mode').choices(
        streamIncrementalOutputModeSchema.literals,
      ),
    )
    .optionsGroup('Background and JSONL:')
    .option('--readiness-http <url>', 'background HTTP readiness endpoint')
    .option('--readiness-tcp <host:port>', 'background TCP readiness endpoint')
    .option('--readiness-stderr <regex>', 'background stderr readiness regex')
    .option('--invoke-url <url>', 'background invocation endpoint')
    .option('--shutdown-url <url>', 'optional background graceful shutdown endpoint')
    .addOption(
      new Option('--bridge-concurrency <mode>', 'JSONL bridge concurrency').choices(
        jsonlBridgeTransportSchema.fields.concurrency.literals,
      ),
    )
    .optionsGroup('WebSocket:')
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
    .optionsGroup('Callback:')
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
    .optionsGroup('Timeouts:')
    .option('--timeout <duration>', 'attempt timeout such as 500ms, 60s, or 2m')
    .option('--open-timeout <duration>', 'WebSocket handshake timeout')
    .option('--idle-timeout <duration>', 'WebSocket message idle timeout')
    .option('--attempt-timeout <duration>', 'whole WebSocket attempt timeout')
    .option('--ping-interval <duration>', 'WebSocket ping interval')
    .option('--close-timeout <duration>', 'WebSocket graceful close timeout')
    .option('--stop-timeout <duration>', 'background TERM/grace/KILL timeout')
    .option('--cancel-grace <duration>', 'JSONL in-band cancellation grace')
    .optionsGroup('Saving and output:')
    .option('--name <name>', 'agent display name; defaults to the id')
    .option('--replace', 'replace the definition, reset omitted fields, and keep test references');

  addMutationOptions(add).helpOption(...HELP_OPTION);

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
    constraints: [
      'In --argv-json, --stdin and --body, {{input}} is the whole case input and {{input/question}} one field of it.',
    ],
    urlHint: URL_HINT,
    examples: [
      `attest agent add bot --stdout text --argv-json '["python3","support_bot.py","{{input}}"]'`,
      `attest agent add bot --stdout json --argv-json '["node","bot.mjs"]' --response-pointer /answer`,
      `attest agent add support --argv-json '["node","agent.mjs"]'`,
      `attest agent add chat --stream-url "$CHAT_URL" --stream-format openai-chat --header-env Authorization=CHAT_AUTHORIZATION --body '{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"{{input}}"}]}'`,
      'attest agent import request.curl --type curl --as support --map-body /prompt=/question --response-pointer /answer',
    ],
    options: addOptionHelp(),
  });
};

export { registerAgentAddCommand };
