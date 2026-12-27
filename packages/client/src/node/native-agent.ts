import {
  AGENT_PROTOCOL,
  DEFAULT_REQUEST_BYTES,
  isString,
  parseAgentRequest,
  type AgentRequest,
  type InlineArtifact,
  type JsonValue,
  type Trace,
} from '@attest/contracts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';

type Handler = (
  input: JsonValue,
  context: {
    runId: string;
    caseId: string;
    story?: AgentRequest['story'];
    signal: AbortSignal;
  },
) => Promise<{ output: JsonValue; trace?: Trace; artifacts?: readonly InlineArtifact[] }>;

type ServeAgentOptions = { port: number; handler: Handler; host?: string };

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

const errorEnvelope = (cause: unknown) => ({
  protocol: AGENT_PROTOCOL,
  error: { message: cause instanceof Error ? cause.message : String(cause) },
});

/** Invokes one handler, returning an error envelope for handler failures. */
const respond = async (
  request: AgentRequest,
  handler: Handler,
  signal: AbortSignal,
): Promise<string> => {
  try {
    const { output, trace, artifacts } = await handler(request.input, {
      runId: request.run_id,
      caseId: request.case_id,
      story: request.story,
      signal,
    });

    return JSON.stringify({ protocol: AGENT_PROTOCOL, output, trace, artifacts });
  } catch (cause) {
    return JSON.stringify(errorEnvelope(cause));
  }
};

/** Owns stdout for a one-shot CLI agent and exits after flushing its reply. */
const runAgent = async (handler: Handler): Promise<void> => {
  const writeReply = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const controller = new AbortController();
  const cancel = () => controller.abort();

  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);

  let reply: string;
  let code = 0;

  try {
    const request = await readInvocation(process.stdin);

    reply = await respond(request, handler, controller.signal);
  } catch (cause) {
    reply = JSON.stringify(errorEnvelope(cause));
    code = 1;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }

  const written = await new Promise<boolean>((resolve) => {
    writeReply(`${reply}\n`, (error) => resolve(error === undefined || error === null));
  });

  process.exit(written ? code : 1);
};

/** Answers one native HTTP POST and aborts the handler when the caller disconnects. */
const respondToHttp = async (
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  handler: Handler,
): Promise<void> => {
  if (incoming.method !== 'POST') {
    outgoing.writeHead(405, { allow: 'POST' }).end();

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
  port,
  handler,
  host = '127.0.0.1',
}: ServeAgentOptions): Promise<ServedAgent> => {
  const server = createServer((incoming, outgoing) => {
    void respondToHttp(incoming, outgoing, handler);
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

  const url = new URL('http://localhost');
  url.hostname = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  url.port = String(address.port);
  let closing: Promise<void> | undefined;

  return {
    url: url.origin,
    close: () => {
      closing ??= new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );

      return closing;
    },
  };
};

export { runAgent, serveAgent, type Handler, type ServeAgentOptions, type ServedAgent };
