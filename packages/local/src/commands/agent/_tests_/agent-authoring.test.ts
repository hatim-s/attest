import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { COMMAND_REQUEST_SCHEMA_ID, type AgentResource } from '@attest/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LocalError } from '../../../errors/index.js';
import { loadProject } from '../../../project/index.js';
import { agentTestCommand } from '../authoring/case-input-mapping.js';
import { createAgentResource } from '../authoring/resource-builder.js';
import { validateNativeAgentResource } from '../authoring/resource-validation.js';
import { createCurlImportRequest, type CurlImportFields } from '../curl-import-request.js';
import { runAgentImportCommand } from '../import.js';
import { createAgentProject, snapshotFiles } from './support/agent-project.js';

const noStdin = (): Promise<string> => Promise.reject(new Error('stdin must not be read'));

/** Runs one import request against the fixture project without reading stdin. */
const importCommand = (
  root: string,
  request: Parameters<typeof runAgentImportCommand>[0]['request'],
) =>
  runAgentImportCommand({
    interactive: false,
    project: root,
    readStdin: noStdin,
    request,
    workingDirectory: root,
  });

const importAgent = (
  root: string,
  request: Parameters<typeof runAgentImportCommand>[0]['request'],
) => Effect.runPromiseExit(importCommand(root, request)).then((exit) => valueFromExit(exit));

const importCurl = (
  root: string,
  fields: Omit<CurlImportFields, 'responsePointer'> & { responsePointer?: string },
) =>
  Effect.runPromiseExit(
    createCurlImportRequest({ responsePointer: '', ...fields }).pipe(
      Effect.flatMap((request) => importCommand(root, request)),
    ),
  ).then((exit) => valueFromExit(exit));

const importJson = (root: string, source: string, as: string) =>
  importAgent(root, {
    schema: COMMAND_REQUEST_SCHEMA_ID,
    command: 'agent.import',
    source,
    source_type: 'json',
    agent_id: as,
  });

const websocketAgent = (
  transport: Partial<Extract<AgentResource['transport'], { kind: 'websocket' }>>,
): AgentResource => ({
  schema: 'attest.agent',
  id: 'source',
  name: 'WebSocket',
  transport: {
    kind: 'websocket',
    lifecycle: 'per_run',
    connection_mode: 'multiplexed',
    framing: 'text_json',
    url: 'wss://agent.example/socket',
    request_template: { request_id: '{{request_id}}', request: '{{request}}' },
    request_id_pointer: '/request_id',
    acknowledgement_pointer: '/type',
    acknowledgement_values: ['acknowledgement'],
    result_pointer: '/output',
    error_pointer: '/error',
    open_timeout_ms: 1_000,
    message_idle_timeout_ms: 4_000,
    attempt_timeout_ms: 10_000,
    ping_interval_ms: 2_000,
    close_timeout_ms: 500,
    retry_boundary: 'before_acknowledgement',
    replay_after_acknowledgement: false,
    ...transport,
  },
});

/** Awaits an expected local error so its message and details can be checked for leaked values. */
const rejection = async (pending: Promise<unknown>): Promise<LocalError> => {
  const error: unknown = await pending.then(
    () => undefined,
    (cause: unknown) => cause,
  );

  if (!(error instanceof LocalError)) throw new Error('Expected a LocalError rejection.');

  return error;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

it('rejects unsupported placeholders in authored HTTP bodies', async () => {
  const failure = await rejection(
    Effect.runPromiseExit(
      validateNativeAgentResource({
        schema: 'attest.agent',
        id: 'mapped',
        name: 'Mapped',
        transport: {
          kind: 'http',
          lifecycle: 'external',
          response_mode: 'mapped',
          request: {
            method: 'POST',
            url: 'https://example.test/invoke',
            body: { messages: [{ content: '{{case/question}}' }] },
          },
          extraction: { result_pointer: '/answer' },
        },
      }),
    ).then(valueFromExit),
  );

  expect(failure.message).toContain('unsupported placeholder');
});

describe('agent import', () => {
  it('imports a cURL polling request with env-bound headers and a mapped body', async () => {
    const root = await createAgentProject();
    const secret = 'curl-polling-super-secret';
    await writeFile(
      join(root, 'polling.curl'),
      `curl 'https://agent.example/submit' -H 'Authorization: Bearer ${secret}' -H 'Content-Type: application/json' --data-raw '{"prompt":"replace-me"}'`,
    );

    const imported = await importCurl(root, {
      agentId: 'polling-curl',
      source: 'polling.curl',
      headerEnv: ['Authorization=ATTEST_CURL_POLLING_SECRET'],
      mapBody: ['/prompt=/question'],
      responsePointer: '/answer',
      pollJobIdPointer: '/job_id',
      pollStatusUrlPointer: '/status_url',
      pollStatusPointer: '/status',
      pollSuccess: ['"done"'],
      pollFailure: ['"failed"'],
      pollMinimumInterval: '1ms',
      pollMaximumInterval: '5ms',
    });

    expect(imported.result.definition_preview).toMatchObject({
      request: { headers: { Authorization: '[from_env:ATTEST_CURL_POLLING_SECRET]' } },
    });
    expect(JSON.stringify(imported)).not.toContain(secret);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    expect(loaded.agents.find(({ id }) => id === 'polling-curl')?.transport).toMatchObject({
      kind: 'polling',
      submit: {
        headers: { Authorization: { from_env: 'ATTEST_CURL_POLLING_SECRET' } },
        body: { prompt: '{{input/question}}' },
      },
    });

    const written = Object.entries(await snapshotFiles(root)).filter(
      ([path]) => path !== 'polling.curl',
    );

    expect(JSON.stringify(written)).not.toContain(secret);
  });

  it('lists the captured values that stay in the agent file, without repeating them', async () => {
    const root = await createAgentProject();
    await writeFile(
      join(root, 'literal.curl'),
      "curl 'https://agent.example/run?locale=en&key=theme-fake' -H 'X-Trace: trace-fake' -H 'X-Auth-Key: secret-fake'",
    );

    const { result, warnings } = await importCurl(root, {
      agentId: 'literal',
      source: 'literal.curl',
      allowLiteral: ['key'],
      headerEnv: ['X-Auth-Key=CURL_AUTH_KEY'],
    });

    expect(warnings?.map(({ message }) => message)).toEqual([
      expect.stringContaining('header values as plain text: "X-Trace".'),
      expect.stringContaining('query values as plain text: "locale", "key".'),
      expect.stringMatching(
        /^Every case would send the same request\. Write `\{\{input\}\}` .* belongs, then run `.* --replace`\.$/u,
      ),
    ]);
    expect(result.definition_preview).toMatchObject({
      request: {
        headers: { 'X-Trace': 'trace-fake', 'X-Auth-Key': '[from_env:CURL_AUTH_KEY]' },
        query: { locale: 'en', key: 'theme-fake' },
      },
    });
    expect(JSON.stringify(warnings)).not.toContain('fake');

    // The saved agent loads again: every later check accepts what the user allowed.
    const { agents } = valueFromExit(await Effect.runPromiseExit(loadProject({ project: root })));
    expect(agents.find(({ id }) => id === 'literal')).toBeDefined();
  });

  it('gives the whole import command when nothing reads the case input', async () => {
    const root = await createAgentProject();
    await writeFile(
      join(root, 'my chat'),
      `curl https://agent.example/chat -H 'Authorization: Bearer secret-fake' --json '{"lang":"en","chat":{"question":"Hi"}}'`,
    );

    const fields = {
      agentId: 'chat',
      attemptTimeout: '2m',
      bearerEnv: 'CHAT_TOKEN',
      responsePointer: '/data/reply',
      retries: '2',
      retryDelay: '1s',
      source: 'my chat',
    };

    const { result, warnings } = await importCurl(root, fields);

    const command = `attest agent import 'my chat' --type curl --as chat --project ${root} --bearer-env CHAT_TOKEN --map-body /chat/question= --response-pointer /data/reply --attempt-timeout 120000ms --retries 2 --retry-delay 1000ms --replace`;

    expect(result.next_command).toBe(command);
    expect(warnings?.at(-1)?.message).toBe(
      `Every case would send the same request. To put the case input in the \`/chat/question\` field, run \`${command}\`.`,
    );
    expect(JSON.stringify(warnings)).not.toContain('secret-fake');

    const repaired = await importCurl(root, {
      ...fields,
      mapBody: ['/chat/question='],
      replace: true,
    });

    expect(repaired.warnings?.map(({ code }) => code)).not.toContain('case_input_not_mapped');
    expect(repaired.result.next_command).toContain('attest agent test chat');
  });

  // `--map-body` splits at the first `=`, and the second body has no field that looks like a text.
  it.each(['{"a=b":{"message":"Hi"}}', '{"zz":"Hi"}'])(
    'does not offer a command that cannot repair the body %s',
    async (body) => {
      const root = await createAgentProject();
      await writeFile(join(root, 'chat.curl'), `curl https://agent.example/chat --json '${body}'`);

      const { result, warnings } = await importCurl(root, { agentId: 'chat', source: 'chat.curl' });
      expect(warnings?.at(-1)?.message).toContain('Write `{{input}}` in the request body or URL');
      // The same import again would change nothing, so a script that follows it would never stop.
      expect(result.next_command).toContain('attest agent test chat');
    },
  );

  it('repairs an import in JSON when no flags can repeat it', async () => {
    const root = await createAgentProject();
    await writeFile(
      join(root, 'chat.curl'),
      `curl https://agent.example/chat --json '{"question":"Hi"}'`,
    );

    const { result, warnings } = await importAgent(root, {
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'agent.import',
      source: 'chat.curl',
      source_type: 'curl',
      agent_id: 'chat',
      extraction: { result_pointer: '/answer' },
      limits: { artifact_count: 2 },
    });

    expect(warnings?.at(-1)?.message).toContain('to `placeholders` in the request');
    expect(result.next_command).toContain('attest agent test chat');
  });

  it('reads a project-contained cURL body file and rejects outside, symlinked, and oversized ones', async () => {
    const root = await createAgentProject();
    await writeFile(join(root, 'request.json'), '{"prompt":"hello"}');
    await writeFile(join(root, 'file.curl'), 'curl https://agent.example --data @request.json');
    await importCurl(root, { agentId: 'file-body', source: 'file.curl' });
    expect(
      (
        await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
          valueFromExit(exit),
        )
      ).agents.find(({ id }) => id === 'file-body'),
    ).toMatchObject({
      transport: { request: { body: { prompt: 'hello' }, body_encoding: 'json' } },
    });

    await writeFile(join(root, '..', 'outside-body.json'), '{}');
    await writeFile(
      join(root, 'outside.curl'),
      'curl https://agent.example --data @../outside-body.json',
    );
    await symlink('request.json', join(root, 'linked.json'));
    await writeFile(join(root, 'linked.curl'), 'curl https://agent.example --data @linked.json');
    await writeFile(join(root, 'large.txt'), 'x'.repeat(128));
    await writeFile(join(root, 'large.curl'), 'curl https://agent.example --data @large.txt');
    const before = await snapshotFiles(root);

    for (const [source, diagnostic, requestCapBytes] of [
      ['outside.curl', 'file_body_outside_project', undefined],
      ['linked.curl', 'unsafe_file_body', undefined],
      ['large.curl', 'unsafe_file_body', '64'],
    ] as const) {
      await expect(
        importCurl(root, { agentId: 'rejected', source, requestCapBytes }),
      ).rejects.toMatchObject({ code: 'cli_usage', details: { diagnostic } });
    }

    expect(await snapshotFiles(root)).toEqual(before);
  });

  it('imports bounded remote JSON without following redirects or echoing the URL', async () => {
    const root = await createAgentProject();

    const remote: AgentResource = {
      schema: 'attest.agent',
      id: 'remote-source',
      name: 'Remote',
      transport: { kind: 'native_cli', lifecycle: 'per_case', argv: ['node', 'agent.mjs'] },
    };

    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(
        url.endsWith('/redirect')
          ? new Response(null, { status: 302 })
          : new Response(JSON.stringify(remote), { status: 200 }),
      ),
    );
    await importJson(root, 'https://catalog.example/agent.json', 'remote');
    expect(
      (
        await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
          valueFromExit(exit),
        )
      ).agents.map(({ id }) => id),
    ).toContain('remote');

    const redirected = await rejection(
      importJson(root, 'https://catalog.example/redirect', 'redirected'),
    );

    expect(redirected).toMatchObject({ code: 'cli_usage', details: { http_status: 302 } });
    expect(JSON.stringify([redirected.message, redirected.details])).not.toContain(
      'catalog.example',
    );
  });

  it('rejects literal credentials and unsupported policies in imported JSON before writing', async () => {
    const root = await createAgentProject();

    const http = {
      kind: 'http',
      lifecycle: 'external',
      response_mode: 'attest_envelope',
      request: { url: 'https://agent.example/invoke', method: 'POST' },
      extraction: { result_pointer: '' },
    } as const;

    const cases: readonly {
      expected: object;
      hint?: string;
      resource: AgentResource;
      secret?: string;
    }[] = [
      {
        resource: {
          ...websocketAgent({}),
          transport: {
            ...http,
            response_mode: 'mapped',
            request: {
              ...http.request,
              url: 'https://agent.example/invoke?credential=literal-value',
            },
          },
        },
        secret: 'literal-value',
        expected: {},
      },
      {
        resource: websocketAgent({ headers: { 'X-API-Key': 'literal-header-secret' } }),
        secret: 'literal-header-secret',
        expected: { message: 'Sensitive WebSocket headers must use references.' },
      },
      {
        resource: websocketAgent({
          request_template: {
            request_id: '{{request_id}}',
            nested: [{ token: 'template-secret' }],
          },
        }),
        secret: 'template-secret',
        expected: {
          message: 'WebSocket request templates cannot contain credential-like fields.',
          path: '/agent/transport/request_template/nested/0/token',
        },
        hint: '--header-env',
      },
      {
        resource: { ...websocketAgent({}), transport: http, timeouts: { connect_ms: 10 } },
        expected: { path: '/agent/timeouts/connect_ms' },
      },
    ];

    const before = await snapshotFiles(root);

    for (const { expected, hint, resource, secret } of cases) {
      await writeFile(join(root, 'unsafe.json'), JSON.stringify(resource));
      const error = await rejection(importJson(root, 'unsafe.json', 'unsafe'));
      expect(error).toMatchObject({ code: 'project_invalid', ...expected });

      if (hint !== undefined) expect(error.hint).toContain(hint);

      if (secret !== undefined) {
        expect(JSON.stringify([error.message, error.details])).not.toContain(secret);
      }
    }

    const after = await snapshotFiles(root);
    delete after['unsafe.json'];
    expect(after).toEqual(before);
  });
});

describe('agent add authoring', () => {
  it('rejects fixed stdin without an argv mapping and explains native placeholders', async () => {
    const examples = [
      { argvJson: '["node","bot.mjs"]', stdout: 'text' as const, stdin: 'fixed text' },
      { argvJson: '["node","bot.mjs","{{input}}"]' },
      { argvJson: '["node","bot.mjs"]', stdin: '{{input}}' },
    ];

    for (const fields of examples) {
      const result = await Effect.runPromiseExit(
        Effect.result(createAgentResource({ agentId: 'bot', ...fields })),
      ).then(valueFromExit);

      expect(result._tag).toBe('Failure');

      if (result._tag === 'Failure')
        expect(result.failure.message).toMatch(/--stdout|stdin must map case input/u);
    }
  });

  it.each(['openai-chat', 'ai-sdk-ui', 'anthropic-messages'] as const)(
    'requires a request body for %s',
    async (streamFormat) => {
      const result = await Effect.runPromiseExit(
        Effect.result(
          createAgentResource({
            agentId: 'chat',
            streamUrl: 'https://agent.example/chat',
            streamFormat,
          }),
        ),
      ).then(valueFromExit);

      expect(result._tag).toBe('Failure');

      if (result._tag === 'Failure') expect(result.failure.hint).toContain('--body');
    },
  );

  it('rejects cURL extraction flags that a stream preset would ignore', async () => {
    const result = await Effect.runPromiseExit(
      Effect.result(
        createCurlImportRequest({
          agentId: 'chat',
          streamFormat: 'openai-chat',
          source: 'chat.curl',
          responsePointer: '/ignored',
        }),
      ),
    ).then(valueFromExit);

    expect(result._tag).toBe('Failure');

    if (result._tag === 'Failure') expect(result.failure.message).toContain('--response-pointer');
  });

  it('rejects credential-like WebSocket request-template fields from flags', async () => {
    const exit = await Effect.runPromiseExit(
      createAgentResource({
        agentId: 'unsafe-flags',
        webSocketUrl: 'wss://agent.example/socket',
        requestTemplate: JSON.stringify({
          request_id: '{{request_id}}',
          nested: { api_key: 'flag-template-secret' },
        }),
      }),
    );

    // A typed failure, not a defect that merely carries a LocalError.
    const [error, ...others] = Exit.isFailure(exit)
      ? exit.cause.reasons.map((reason) => (Cause.isFailReason(reason) ? reason.error : reason))
      : [];

    if (!(error instanceof LocalError)) throw new Error('Expected one typed LocalError failure.');
    expect(others).toEqual([]);
    expect(error).toMatchObject({
      code: 'project_invalid',
      message: 'WebSocket request templates cannot contain credential-like fields.',
      path: '/agent/transport/request_template/nested/api_key',
    });
    expect(error.hint).toContain('--header-env');
  });
});

it.each([
  ['?key=url-secret', 'The URL holds a credential after the `?`.', '--query-env'],
  ['?lang=en', 'The URL has query values after the `?`.', 'attest agent import'],
  ['#url-secret', 'The URL has a part after the `#`, which is never sent.', 'Delete'],
])('says what is wrong with the end of the URL in %s', async (end, message, repair) => {
  const error = await rejection(
    Effect.runPromiseExit(
      createAgentResource({ agentId: 'bot', nativeHttp: `https://agent.example/chat${end}` }),
    ).then(valueFromExit),
  );

  expect(error).toMatchObject({ message, path: '/agent/transport/request/url' });
  expect(error.hint).toContain(repair);
  expect(JSON.stringify([error.message, error.hint])).not.toContain('url-secret');
});

it('gives the option for a password in a URL', async () => {
  const error = await rejection(
    Effect.runPromiseExit(
      createAgentResource({ agentId: 'bot', nativeHttp: 'https://me:url-secret@agent.example' }),
    ).then(valueFromExit),
  );

  expect(error.message).toBe('The URL holds a user name or a password.');
  expect(error.hint).toContain('--header-env');
});

it('suggests a test input with every field a WebSocket agent reads', () => {
  const agent = websocketAgent({
    request_template: { request_id: '{{request_id}}', body: { text: '{{input/question}}' } },
  });

  expect(agentTestCommand(agent)).toBe(`attest agent test source --input '{"question":"hello"}'`);
});

it('suggests a test input with every field a callback trigger reads', () => {
  const agent: AgentResource = {
    ...websocketAgent({}),
    transport: {
      kind: 'callback',
      lifecycle: 'external',
      trigger: {
        url: 'https://agent.example/{{input/zone}}',
        method: 'POST',
        headers: { 'x-order': '{{input/order}}' },
      },
    },
  };

  expect(agentTestCommand(agent)).toBe(
    `attest agent test source --input '{"zone":"hello","order":"hello"}'`,
  );
});
