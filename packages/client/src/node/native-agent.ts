import {
  AGENT_PROTOCOL,
  DEFAULT_REQUEST_BYTES,
  isString,
  parseAgentRequest,
  parseAgentResponse,
  type AgentErrorResponse,
  type AgentRequest,
  type InlineArtifact,
  type JsonValue,
  type Trace,
} from '@attest/contracts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';

type NativeAgentResult = (
  { output: JsonValue; error?: never } | { error: AgentErrorResponse['error']; output?: never }
) & { trace?: Trace; artifacts?: readonly InlineArtifact[] };

type NativeAgentHandler = (
  input: JsonValue,
  context: {
    runId: string;
    caseId: string;
    story?: AgentRequest['story'];
    signal: AbortSignal;
  },
) => NativeAgentResult | Promise<NativeAgentResult>;

type ServeAgentOptions = { port?: number; handler: NativeAgentHandler; host?: string };

type ServedAgent = { url: string; close: () => Promise<void> };

/** Reads a bounded request and decodes the native envelope at the Node boundary. */
const readInvocation = async (source: Readable): Promise<AgentRequest> => {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of source.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk) && !isString(chunk)) throw new Error('Expected a byte stream.');
    const bytes = Buffer.from(chunk);

    size += bytes.length;

    if (size > DEFAULT_REQUEST_BYTES) throw new Error('Agent request exceeded its byte limit.');
    chunks.push(bytes);
  }

  const parsed = parseAgentRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));

  if (!parsed.ok)
    throw new Error(`Invalid agent request: ${parsed.error[0]?.message ?? 'invalid envelope'}`);

  return parsed.value;
};

const errorEnvelope = (cause: unknown) => {
  const message = cause instanceof Error ? cause.message : String(cause);

  const code =
    cause instanceof Error && 'code' in cause && isString(cause.code) ? cause.code : undefined;

  return { protocol: AGENT_PROTOCOL, error: { message, code } };
};

/** Invokes one handler, returning an error envelope for handler failures. */
const respond = async (
  request: AgentRequest,
  handler: NativeAgentHandler,
  signal: AbortSignal,
): Promise<string> => {
  try {
    const result = await handler(request.input, {
      runId: request.run_id,
      caseId: request.case_id,
      story: request.story,
      signal,
    });

    const reply = { protocol: AGENT_PROTOCOL, ...result };

    reply.protocol = AGENT_PROTOCOL;

    if (!parseAgentResponse(reply).ok)
      return JSON.stringify(
        errorEnvelope(
          new Error(
            'Return { output } with a JSON value or { error: { message, code? } } from the agent handler.',
          ),
        ),
      );

    return JSON.stringify(reply);
  } catch (cause) {
    return JSON.stringify(errorEnvelope(cause));
  }
};

/** Owns stdout for a one-shot CLI agent and exits after flushing its reply. */
const runAgent = async (handler: NativeAgentHandler): Promise<void> => {
  const writeReply = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const controller = new AbortController();
  let shutdown: ReturnType<typeof setTimeout> | undefined;

  const cancel = (exitCode: number): void => {
    if (shutdown !== undefined) return;

    shutdown = setTimeout(() => process.exit(exitCode), 1000);
    controller.abort();
  };

  const interrupt = () => cancel(130);
  const terminate = () => cancel(143);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);

  let reply: string;
  let code = 0;

  try {
    const request = await readInvocation(process.stdin);

    reply = await respond(request, handler, controller.signal);
  } catch (cause) {
    reply = JSON.stringify(errorEnvelope(cause));
    code = 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    clearTimeout(shutdown);
  }

  const written = await new Promise<boolean>((resolve) => {
    writeReply(`${reply}\n`, (error) => resolve(error === undefined || error === null));
  });

  process.exit(written ? code : 1);
};

/** Matches loopback names or IPv4 and IPv6 loopback addresses. */
const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(host);

/** Answers one native HTTP POST and aborts the handler when the caller disconnects. */
const respondToHttp = async (
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  handler: NativeAgentHandler,
  loopback: boolean,
): Promise<void> => {
  if (incoming.method !== 'POST') {
    outgoing.writeHead(405, { allow: 'POST' }).end();

    return;
  }

  const origin = incoming.headers.origin;

  if (
    loopback &&
    origin !== undefined &&
    (!URL.canParse(origin) || !isLoopback(new URL(origin).hostname))
  ) {
    outgoing.writeHead(403, { connection: 'close' }).end();

    return;
  }

  const controller = new AbortController();
  const disconnected = () => controller.abort();

  outgoing.once('close', disconnected);

  try {
    const request = await readInvocation(incoming);
    const reply = await respond(request, handler, controller.signal);

    if (!outgoing.destroyed)
      outgoing.writeHead(200, { 'content-type': 'application/json' }).end(reply);
  } catch (cause) {
    if (!outgoing.destroyed)
      outgoing
        .writeHead(400, { 'content-type': 'application/json', connection: 'close' })
        .end(JSON.stringify(errorEnvelope(cause)));
  } finally {
    outgoing.off('close', disconnected);
  }
};

/** Listens for native HTTP agent invocations until the caller closes the server. */
const serveAgent = async ({
  port = 0,
  handler,
  host = '127.0.0.1',
}: ServeAgentOptions): Promise<ServedAgent> => {
  let loopback = false;

  const server = createServer((incoming, outgoing) => {
    void respondToHttp(incoming, outgoing, handler, loopback);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();

  if (address === null || isString(address)) {
    server.close();
    throw new Error('Agent server did not bind a TCP port.');
  }

  loopback = isLoopback(address.address);
  const url = new URL('http://localhost');
  url.hostname = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  url.port = String(address.port);
  let closing: Promise<void> | undefined;

  return {
    url: url.origin,
    close: () => {
      closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        server.closeAllConnections();
      });

      return closing;
    },
  };
};

export { runAgent, serveAgent, type NativeAgentHandler, type ServeAgentOptions, type ServedAgent };
