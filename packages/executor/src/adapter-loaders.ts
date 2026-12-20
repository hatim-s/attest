import * as Effect from 'effect/Effect';

import { AgentInvocationError } from './errors.js';
import { foreign } from './isolation/operation.js';

/**
 * Imports one transport implementation when an agent of that kind is invoked. A CLI agent then
 * never loads the HTTP, WebSocket, stream, callback, process or sandbox adapters, and with them
 * Node's TLS, HTTP/2 and DNS modules. The module loader caches each import, so later calls reuse
 * the loaded module. A failed import fails only the invocation that needed it, with the same
 * `spawn_failed` code a sandbox that cannot start reports.
 */
const loadTransport = <Module>(
  transport: string,
  load: () => Promise<Module>,
): Effect.Effect<Module, AgentInvocationError> =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      new AgentInvocationError(
        'spawn_failed',
        `Could not load the ${transport} agent transport. Reinstall Attest.`,
        { cause },
      ),
  });

/** Native HTTP invocation for `{ type: 'http' }` targets. */
const loadHttpInvoker = loadTransport('HTTP', () => import('./http-invoker.js'));

/** Mapped HTTP agents, including polling. */
const loadMappedHttpTransport = loadTransport(
  'mapped HTTP',
  () => import('./adapters/http/mapped-http-adapter.js'),
);

/** SSE and JSONL streaming agents. */
const loadStreamTransport = loadTransport(
  'streaming',
  () => import('./adapters/stream/stream-adapter.js'),
);

/** Run-scoped and per-case WebSocket sessions. */
const loadWebSocketTransport = loadTransport(
  'WebSocket',
  () => import('./adapters/websocket/index.js'),
);

/** Callback agents and the loopback completion receiver they post to. */
const loadCallbackTransport = loadTransport(
  'callback',
  () => import('./adapters/callback/index.js'),
);

/** Background agent processes; this adapter talks to its process over HTTP. */
const loadBackgroundTransport = loadTransport(
  'background process',
  () => import('./adapters/process/background-adapter.js'),
);

/** JSONL bridge processes over stdio. */
const loadJsonlBridgeTransport = loadTransport(
  'JSONL bridge',
  () => import('./adapters/process/jsonl-bridge-adapter.js'),
);

/** Agents that run inside a Vercel Sandbox VM. */
const loadSandboxTransport = loadTransport(
  'Vercel sandbox',
  () => import('./adapters/sandbox/vercel-sandbox-adapter.js'),
);

/**
 * The Vercel sandbox case environment used for exec metric isolation. A failed import is a
 * `foreign_operation_failed` environment error, like any other failed sandbox SDK call.
 */
const loadVercelSandboxIsolation = foreign(() => import('./isolation/vercel.js'));

export {
  loadTransport,
  loadBackgroundTransport,
  loadCallbackTransport,
  loadHttpInvoker,
  loadJsonlBridgeTransport,
  loadMappedHttpTransport,
  loadSandboxTransport,
  loadStreamTransport,
  loadVercelSandboxIsolation,
  loadWebSocketTransport,
};
