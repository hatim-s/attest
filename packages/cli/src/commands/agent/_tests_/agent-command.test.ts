import { valueFromExit } from '@attest/local';
import * as Effect from 'effect/Effect';
import { access, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGENT_PROTOCOL,
  isJsonObject,
  isString,
  type AgentResource,
  type JsonValue,
} from '@attest/contracts';
import { applyProjectMutation, loadProject } from '@attest/local/project';
import { openStore, withStoreScope } from '@attest/local/store';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createEmptyProject,
  createFixtureProject,
  runCommand,
  runJson,
  snapshotTree,
  runHelp,
} from '../../../_tests_/support/cli-test-support.js';
import { projectResources } from '../../../_tests_/support/project-fixture.js';
import type { CliInteraction } from '../../shared/cli-interaction.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/native-agent.cjs', import.meta.url));

const originalWebSocketToken = process.env.ATTEST_WS_TOKEN;

const isRecordedProbe = (value: JsonValue | undefined): value is { recorded_run_id: string } =>
  isJsonObject(value) && typeof value.recorded_run_id === 'string';

/** A TTY terminal whose prompt answers come from `answer`. */
const tty = (answer: (question: string) => string): Partial<CliInteraction> => ({
  inputIsTTY: true,
  outputIsTTY: true,
  prompt: (question) => Promise.resolve(answer(question)),
});

const echoArgv = JSON.stringify([process.execPath, FIXTURE, 'echo']);

/** The WebSocket transport every authoring route must produce for the same inputs. */
const canonicalTransport = (): Extract<AgentResource['transport'], { kind: 'websocket' }> => ({
  kind: 'websocket',
  lifecycle: 'per_run',
  connection_mode: 'multiplexed',
  framing: 'text_json',
  url: 'wss://agent.example/socket',
  headers: { Authorization: { from_env: 'ATTEST_WS_TOKEN' } },
  subprotocol: 'attest',
  request_template: { request_id: '{{request_id}}', request: '{{request}}' },
  request_id_pointer: '/request_id',
  acknowledgement_pointer: '/type',
  acknowledgement_values: ['acknowledgement'],
  result_pointer: '/output',
  error_pointer: '/error',
  trace_pointer: '/trace',
  open_timeout_ms: 1_000,
  message_idle_timeout_ms: 4_000,
  attempt_timeout_ms: 10_000,
  ping_interval_ms: 2_000,
  close_timeout_ms: 500,
  retry_boundary: 'before_acknowledgement',
  replay_after_acknowledgement: false,
});

const canonicalWebSocketAgent = (id: string): AgentResource => ({
  schema: 'attest.agent',
  id,
  name: id,
  transport: canonicalTransport(),
  redaction: { headers: ['Authorization'] },
  capabilities: { trace: true },
});

afterEach(() => {
  if (originalWebSocketToken === undefined) delete process.env.ATTEST_WS_TOKEN;
  else process.env.ATTEST_WS_TOKEN = originalWebSocketToken;
});

it('leads from a URL to the import, and says which field each option names', async () => {
  const root = await createEmptyProject();
  const url = 'http://127.0.0.1:1/ask';

  for (const argv of [
    ['agent', 'add', 'api', url],
    ['agent', 'add', 'api', '--url', url],
  ])
    expect((await runJson(root, argv)).document).toHaveProperty(
      'error.hint',
      expect.stringContaining('attest agent import request.curl'),
    );

  await writeFile(join(root, 'api.curl'), `curl ${url} --json '{"model":"x","question":"old"}'`);

  const importApi = (...flags: string[]) =>
    runJson(root, ['agent', 'import', 'api.curl', '--as', 'api', '--dry-run', ...flags]);

  const { document } = await importApi();
  expect(document).toHaveProperty(
    'result.notes.0',
    expect.stringContaining('`/answer` field of the reply'),
  );
  expect(document).toHaveProperty(
    'warnings.0.message',
    expect.stringContaining(
      '`attest agent import api.curl --as api --map-body /question= --replace`',
    ),
  );

  // The pasted value may be a secret, so the message names the body field only.
  const misread = await importApi('--map-body', '/question={{input}}');
  expect(misread.document).toMatchObject({
    error: {
      message: 'Could not read what --map-body puts in /question.',
      path: '--map-body',
      hint: 'Write `/question=` to send the whole input, or `/question=/name` to send one field of it.',
    },
  });
  expect((await importApi('--map-body', '/prompt=')).document).toMatchObject({
    error: { path: '--map-body', hint: 'Its fields are /model, /question.' },
  });
  expect((await importApi('--response-pointer', 'answer')).document).toMatchObject({
    error: { path: '--response-pointer' },
  });
  expect((await importApi('--poll-status-pointer', '/status')).document).toMatchObject({
    error: {
      message:
        'Polling also needs --poll-job-id-pointer, --poll-success, --poll-failure, --poll-minimum-interval, --poll-maximum-interval, --poll-status-url-pointer.',
      path: '--poll-job-id-pointer',
    },
  });
});

it('refuses options for a cURL request on a JSON import', async () => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.json'), '{}');
  const argv = ['agent', 'import', 'agent.json', '--as', 'probe', '--replace', '--name', 'Probe'];

  expect(
    (await runJson(root, [...argv, '--stream-format', 'openai-chat', '--retries', '2'])).document,
  ).toMatchObject({
    error: {
      code: 'cli_usage',
      message: 'This source is read as JSON, which does not take --stream-format, --retries.',
      path: '--stream-format',
    },
  });
  // The other options reach the file, which is empty here.
  // Its problems are places in that file, not options.
  expect((await runJson(root, argv)).document).toMatchObject({
    error: {
      path: '<source>',
      details: { diagnostics: ['/schema', '/id', '/name', '/transport'].map((path) => ({ path })) },
    },
  });
});

it('names the field of an imported file that the agent cannot have', async () => {
  const root = await createEmptyProject();

  await writeFile(
    join(root, 'agent.json'),
    JSON.stringify({
      schema: 'attest.agent',
      id: 'bot',
      name: 'Bot',
      transport: { kind: 'native_cli', argv: ['cat'], lifecycle: 'per_case' },
      retry: { retries: 2, backoff: { kind: 'fixed', delay_ms: 10 } },
    }),
  );

  const { document } = await runJson(root, ['agent', 'import', 'agent.json', '--as', 'bot']);
  expect(document).toMatchObject({
    error: { message: 'A command agent cannot wait between retries.', path: '/agent/retry' },
  });
});

it('says that --fresh-cwd needs a command', async () => {
  const root = await createEmptyProject();
  const url = 'https://agent.example/invoke';
  const argv = ['agent', 'add', 'bot', '--native-http', url, '--fresh-cwd'];

  expect((await runJson(root, argv)).document).toMatchObject({
    error: {
      message: '--native-http does not take --fresh-cwd.',
      path: '--fresh-cwd',
      hint: '--fresh-cwd needs an agent that is a command. Add it with --argv-json or --native-command, or leave --fresh-cwd out.',
    },
  });
});

it('names the field to send when a test input lacks it', async () => {
  const root = await createEmptyProject();
  const argv = JSON.stringify([process.execPath, '-e', 'console.log(1)', '{{input/question}}']);
  await runJson(root, ['agent', 'add', 'bot', '--stdout', 'text', '--argv-json', argv]);

  expect(
    (await runJson(root, ['agent', 'test', 'bot', '--input', 'hello'])).document,
  ).toMatchObject({
    error: {
      hint: `The agent reads the field \`question\`. Run \`attest agent test bot --input '{"question":"hello"}'\`.`,
    },
  });
});

it.each([
  [
    'add',
    [
      'Choose one transport. For any other JSON API, use `attest agent import`',
      'Running a command',
      'Environment and secrets',
      'Reading the reply',
      'Streams',
      'Background and JSONL',
      'WebSocket',
      'Callback',
      'Timeouts',
      'Saving and output',
    ],
  ],
  [
    'import',
    [
      'What to import',
      'Secrets in a cURL request',
      'Mapping the request and reply',
      'Polling',
      'Timeouts, retries and limits',
      'Saving and output',
    ],
  ],
])('groups every option of agent %s in its help', async (verb, groups) => {
  const { errors, output } = await runCommand(process.cwd(), ['agent', verb, '--help']);
  const headings = [...output, ...errors].join('').matchAll(/^(\S.*):\n {2}/gmu);

  // An option added outside a group would show up under Commander's own `Options` heading.
  expect([...headings].map(([, heading]) => heading)).toEqual([
    'Arguments',
    ...groups,
    'Notes',
    'Examples',
  ]);
});

describe('agent commands', () => {
  it('routes --stdout, stream flags, and streaming cURL import to canonical shapes', async () => {
    const root = await createEmptyProject();
    const url = 'http://127.0.0.1:1/chat';

    const argv = JSON.stringify([
      process.execPath,
      '-e',
      'console.log(JSON.stringify({ answer: "ready" }))',
    ]);

    const addCli = await runJson(root, [
      'agent',
      'add',
      'mapped',
      '--argv-json',
      argv,
      '--stdout',
      'json',
      '--response-pointer',
      '/answer',
    ]);

    const addStream = await runJson(root, [
      'agent',
      'add',
      'stream',
      '--stream-url',
      url,
      '--stream-format',
      'openai-chat',
      '--body',
      '{"stream":true}',
    ]);

    const source = join(root, 'chat.curl');
    await writeFile(source, `curl -N ${url} --json '{"stream":true}'`);

    const addImported = await runJson(root, [
      'agent',
      'import',
      'chat.curl',
      '--as',
      'imported',
      '--stream-format',
      'openai-chat',
    ]);

    expect([addCli.exitCode, addStream.exitCode, addImported.exitCode]).toEqual([0, 0, 0]);
    const shown = await runJson(root, ['show', 'agent', 'mapped']);
    expect(shown.document).toHaveProperty('result.resource.transport.stdout', 'json');
    expect(shown.document).toHaveProperty('result.resource.transport.extraction', {
      result_pointer: '/answer',
    });
    expect((await runJson(root, ['show', 'agent', 'imported'])).document).toHaveProperty(
      'result.resource.transport.format',
      'openai-chat',
    );

    const incompatible = await runJson(root, [
      'agent',
      'import',
      'chat.curl',
      '--as',
      'ignored',
      '--stream-format',
      'openai-chat',
      '--response-pointer',
      '/answer',
    ]);

    expect(incompatible.exitCode).not.toBe(0);
    expect(JSON.stringify(incompatible.document)).toContain('--response-pointer');

    await writeFile(
      join(root, 'attest/agents/mapped.json'),
      JSON.stringify({
        schema: 'attest.agent',
        id: 'mapped',
        name: 'Mapped',
        transport: {
          kind: 'mapped_cli',
          lifecycle: 'per_case',
          stdout: 'text',
          argv: [process.execPath, '{{request}}'],
        },
      }),
    );
    const invalid = await runJson(root, ['project', 'validate']);

    expect(invalid.exitCode).not.toBe(0);
    expect(JSON.stringify(invalid.document)).toContain('{{request}} is not a placeholder');
  });

  it('replaces complete agent definitions and keeps the tests that use them', async () => {
    const root = await createFixtureProject();
    const add = ['agent', 'add', 'support', '--argv-json', echoArgv, '--trace'];
    const refused = await runJson(root, add);

    expect(refused.document).toMatchObject({
      error: {
        message: 'Agent support already exists.',
      },
    });
    expect(refused.document).toHaveProperty('error.hint', expect.stringContaining('--replace'));
    const before = await snapshotTree(root);
    const preview = await runJson(root, [...add, '--replace', '--dry-run']);

    expect(preview.document).toMatchObject({
      result: {
        committed: false,
        operations: [
          {
            op: 'update',
            resource: { type: 'agent', id: 'support' },
            references_removed: [],
          },
        ],
      },
    });
    expect(JSON.stringify(preview.document)).toContain('"path":"/transport/argv/1"');
    expect(await snapshotTree(root)).toEqual(before);

    const replaced = await runCommand(root, [...add, '--replace']);
    expect(replaced.output.join('\n')).toContain('Replaced agent support.');
    await writeFile(join(root, 'replacement.curl'), 'curl https://agent.example/invoke');
    expect(
      (await runJson(root, ['agent', 'import', 'replacement.curl', '--as', 'support', '--replace']))
        .exitCode,
    ).toBe(0);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then(valueFromExit);
    expect(loaded.tests).toMatchObject([{ id: 'refund', agent_id: 'support' }]);
    expect(loaded.agents).toMatchObject([{ id: 'support', transport: { kind: 'http' } }]);
    expect(loaded.agents[0]?.capabilities).toBeUndefined();
  });

  it('starts in the project root from any subfolder and honors an explicit cwd', async () => {
    const root = await realpath(await createEmptyProject());
    const workspace = join(root, 'support');
    await mkdir(workspace);
    await writeFile(join(workspace, 'policy.txt'), 'ships to Canada');

    const script = `
      const fs = require('node:fs');
      let policy = null;
      if (fs.existsSync('policy.txt')) policy = fs.readFileSync('policy.txt', 'utf8');
      process.stdin.resume();
      console.log(JSON.stringify({
        protocol: 'attest.agent-invocation',
        output: { cwd: process.cwd(), home: process.env.HOME, tmp: process.env.TMPDIR, policy }
      }));
    `;

    await writeFile(join(workspace, 'bot.cjs'), script);

    const added = await runCommand(root, [
      'agent',
      'add',
      'default-cwd',
      '--argv-json',
      JSON.stringify([process.execPath, 'support/bot.cjs']),
    ]);

    expect(added.exitCode).toBe(0);
    expect(added.output.join(' ')).toContain('The agent starts in the project folder.');
    expect(added.output.join(' ')).toContain('--fresh-cwd');
    expect(added.output.join(' ')).not.toContain('Warning:');

    const configured = await runCommand(root, [
      'agent',
      'add',
      'configured',
      '--argv-json',
      JSON.stringify([process.execPath, 'bot.cjs']),
      '--cwd',
      'support',
    ]);

    expect(configured.exitCode).toBe(0);
    expect(configured.output.join(' ')).not.toContain('Note:');

    for (const callerCwd of [root, workspace]) {
      const probe = await runJson(callerCwd, ['agent', 'test', 'default-cwd']);
      expect(probe.exitCode).toBe(0);
      expect(probe.document).toMatchObject({
        result: { response: { output: { cwd: root, policy: null } } },
      });
    }

    const cwdProbe = await runJson(root, ['agent', 'test', 'configured']);
    expect(cwdProbe.exitCode).toBe(0);
    expect(cwdProbe.document).toMatchObject({
      result: { response: { output: { cwd: workspace, policy: 'ships to Canada' } } },
    });
    expect(JSON.stringify(cwdProbe.document)).not.toContain(join(workspace, 'home'));
    expect(JSON.stringify(cwdProbe.document)).not.toContain(join(workspace, 'tmp'));

    const executable = await runCommand(root, [
      'agent',
      'add',
      'missing-command',
      '--argv-json',
      '["attest-missing-executable","literal.py"]',
    ]);

    expect(executable.exitCode).toBe(0);
    expect(executable.output.join(' ')).toMatch(/executable.*could not be found/i);
    expect(executable.output.join(' ')).not.toContain('literal.py');

    const missingScript = await runCommand(root, [
      'agent',
      'add',
      'missing-script',
      '--argv-json',
      JSON.stringify([process.execPath, 'missing.py']),
    ]);

    expect(missingScript.exitCode).toBe(0);
    expect(missingScript.output).toContainEqual(
      expect.stringContaining(
        `The script "missing.py" could not be found from ${JSON.stringify(root)}`,
      ),
    );
  }, 45_000);

  it('starts each fresh invocation in an empty folder and removes it afterwards', async () => {
    const root = await realpath(await createEmptyProject());

    const script = `
      const fs = require('node:fs');
      process.stdin.resume();
      console.log(JSON.stringify({
        protocol: 'attest.agent-invocation',
        output: {
          cwd: process.cwd(),
          entries: fs.readdirSync('.'),
          home: fs.realpathSync(process.env.HOME),
          tmp: fs.realpathSync(process.env.TMPDIR)
        }
      }));
      fs.writeFileSync('marker', 'created by this attempt');
    `;

    await writeFile(join(root, 'bot.cjs'), script);

    const added = await runCommand(root, [
      'agent',
      'add',
      'fresh',
      '--fresh-cwd',
      '--argv-json',
      JSON.stringify([process.execPath, 'bot.cjs']),
    ]);

    expect(added.exitCode).toBe(0);
    expect(added.output.join(' ')).not.toContain('Note:');

    const shown = await runJson(root, ['show', 'agent', 'fresh']);
    expect(shown.document).toMatchObject({
      result: { resource: { transport: { cwd: { fresh: true } } } },
    });

    const directories = new Set<string>();

    for (let attempt = 0; attempt < 2; attempt++) {
      const probe = await runJson(root, ['agent', 'test', 'fresh']);
      expect(probe.exitCode).toBe(0);
      const result = probe.document.ok ? probe.document.result : undefined;
      const response = isJsonObject(result) ? result.response : undefined;
      const output = isJsonObject(response) ? response.output : undefined;

      if (!isJsonObject(output) || !isString(output.cwd)) throw new Error('Missing agent cwd');

      expect(output.entries).toEqual([]);
      expect(output.cwd).not.toContain(root);
      expect(directories.has(output.cwd)).toBe(false);
      directories.add(output.cwd);
      expect(output.home).toBe(join(output.cwd, '..', 'home'));
      expect(output.tmp).toBe(join(output.cwd, '..', 'tmp'));
      await expect(access(join(output.cwd, '..'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('runs the default agent cwd in the eval worker and resolves a bare script name', async () => {
    const root = await realpath(await createFixtureProject());
    const worker = join(root, 'workers', '0');
    await writeFile(
      join(root, 'bot.cjs'),
      `
      process.stdin.resume();
      if (process.cwd() !== ${JSON.stringify(worker)}) process.exit(1);
      console.log(JSON.stringify({ protocol: 'attest.agent-invocation', output: 'expected' }));
    `,
    );

    const added = await runJson(root, [
      'agent',
      'add',
      'support',
      '--replace',
      '--argv-json',
      JSON.stringify([process.execPath, 'bot.cjs']),
    ]);

    expect(added.exitCode).toBe(0);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then(valueFromExit);

    const candidate = {
      ...projectResources(loaded),
      project: {
        ...loaded.project,
        defaults: {
          ...loaded.project.defaults,
          eval: { workers: { count: 1, directory: 'workers/{worker_index}' } },
        },
      },
    };

    await Effect.runPromiseExit(
      applyProjectMutation({
        candidate,
        expectedProjectHash: loaded.projectHash,
        projectRoot: root,
      }),
    ).then(valueFromExit);

    const run = await runJson(root, ['eval', 'run', 'refund']);
    expect(run.exitCode).toBe(0);
    expect(run.document).toMatchObject({ result: { verdict: 'pass' } });
  });

  it.each(
    [
      ['--argv-json', echoArgv, '--cwd', '.'],
      ['--argv-json', echoArgv, '--sandbox-json', '{"kind":"vercel","files":[]}'],
      ['--jsonl-command', 'node bridge.mjs'],
      ['--background-command', 'node server.mjs'],
      ['--native-http', 'https://example.com/invoke'],
    ].map((flags) => ({ flags })),
  )('rejects --fresh-cwd with $flags', async ({ flags }) => {
    const root = await createEmptyProject();
    const result = await runJson(root, ['agent', 'add', 'invalid', '--fresh-cwd', ...flags]);

    expect(result.exitCode).toBe(2);
    expect(result.document).toMatchObject({ error: { code: 'cli_usage', path: '--fresh-cwd' } });
  });

  it('builds the callback guide resource from flags', async () => {
    const root = await createEmptyProject();

    const result = await runJson(root, [
      'agent',
      'add',
      'async-coder',
      '--name',
      'Async coder',
      '--callback-trigger-url',
      'http://127.0.0.1:8790/runs',
      '--idempotency-header',
      'Idempotency-Key',
      '--callback-artifact-url',
      'http://127.0.0.1:8790/artifacts/{{artifact_id}}',
      '--header',
      'X-Client=attest',
      '--header-env',
      'X-Secret=CALLBACK_TOKEN',
      '--query',
      'region=us',
      '--timeout',
      '10m',
    ]);

    expect(result.exitCode).toBe(0);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    // docs/integrations/callbacks.md agent.json without `retry`, plus the header and query flags.
    expect(loaded.agents).toEqual([
      {
        schema: 'attest.agent',
        id: 'async-coder',
        name: 'Async coder',
        transport: {
          kind: 'callback',
          lifecycle: 'external',
          trigger: {
            url: 'http://127.0.0.1:8790/runs',
            method: 'POST',
            headers: { 'X-Client': 'attest', 'X-Secret': { from_env: 'CALLBACK_TOKEN' } },
            query: { region: 'us' },
          },
          idempotency_header: 'Idempotency-Key',
          artifact_fetch: {
            url: 'http://127.0.0.1:8790/artifacts/{{artifact_id}}',
            method: 'GET',
          },
        },
        timeouts: { attempt_ms: 600_000 },
        redaction: { headers: ['X-Secret'] },
      },
    ]);
  });

  it('routes guided, --from-json, and import requests to canonical resources', async () => {
    const root = await createEmptyProject();
    const questions: string[] = [];

    const guided = await runCommand(root, ['agent', 'add'], {
      interaction: tty((question) => {
        questions.push(question);

        if (question.includes('Apply these changes?')) return 'yes';

        if (question.startsWith('Agent id')) return 'guided';

        if (question.startsWith('Transport')) return 'cli';

        return 'node agent.mjs';
      }),
    });

    expect(guided.exitCode).toBe(0);
    expect(questions.slice(0, 3)).toEqual([
      'Agent id: ',
      'Transport [cli/text/json/http/background/jsonl/stream/websocket]: ',
      'Native command: ',
    ]);
    expect(questions[3]).toContain('Apply these changes? [y/N]');

    const agent = (id: string): AgentResource => ({
      schema: 'attest.agent',
      id,
      name: id,
      transport: { kind: 'native_cli', lifecycle: 'per_case', argv: ['node', 'agent.mjs'] },
    });

    const request = JSON.stringify({
      schema: 'attest.command-request',
      command: 'agent.add',
      agent: agent('requested'),
    });

    const fromJson = await runJson(root, ['agent', 'add', '--from-json', '-'], { stdin: request });
    expect(fromJson.exitCode).toBe(0);

    await writeFile(join(root, 'import.json'), JSON.stringify(agent('source-id')));

    const imported = await runJson(root, [
      'agent',
      'import',
      'import.json',
      '--type',
      'json',
      '--as',
      'imported',
    ]);

    expect(imported.exitCode).toBe(0);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    expect(loaded.agents.map(({ id }) => id)).toEqual(['guided', 'imported', 'requested']);
    expect(loaded.agents.find(({ id }) => id === 'guided')?.transport).toEqual(
      agent('guided').transport,
    );
  });

  it('reports missing non-TTY input and a request that shares stdin with its source', async () => {
    const root = await createEmptyProject();
    const missing = await runJson(root, ['agent', 'add']);
    expect(missing.exitCode).toBe(2);
    expect(missing.document).toMatchObject({
      ok: false,
      command: 'agent.add',
      error: { code: 'cli_missing_input' },
    });

    const request = JSON.stringify({
      schema: 'attest.command-request',
      command: 'agent.import',
      source: '-',
      source_type: 'json',
      agent_id: 'stdin-agent',
    });

    const conflict = await runJson(root, ['agent', 'import', '--from-json', '-'], {
      stdin: request,
    });

    expect(conflict.exitCode).toBe(2);
    expect(conflict.document).toMatchObject({
      error: {
        code: 'cli_usage',
        message: 'The command request and its source cannot share stdin.',
      },
    });
  });

  it('keeps literal filename-like arguments and interpreter option values unchanged', async () => {
    const root = await createEmptyProject();
    await writeFile(join(root, 'report'), '');
    await writeFile(join(root, 'existing.js'), '');

    const program =
      'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({ protocol: "attest.agent-invocation", output: process.argv[1] })));';

    for (const [id, argument] of [
      ['literal', 'report'],
      ['filename', 'existing.js'],
    ] as const) {
      const added = await runJson(root, [
        'agent',
        'add',
        id,
        '--cwd',
        '.',
        '--argv-json',
        JSON.stringify([process.execPath, '--conditions', 'fixture.js', '-e', program, argument]),
      ]);

      expect(added.exitCode).toBe(0);

      const tested = await runJson(root, ['agent', 'test', id]);
      expect(tested.document).toMatchObject({
        ok: true,
        result: { response: { output: argument } },
      });
    }
  }, 20_000);

  it('passes --argv-json elements literally without shell semantics', async () => {
    const root = await createEmptyProject();
    const marker = join(root, 'must-not-exist');
    const hostileArgument = `;touch ${marker}`;
    const argv = JSON.stringify([process.execPath, FIXTURE, 'echo', hostileArgument, '$(false)']);
    expect((await runJson(root, ['agent', 'add', 'safe', '--argv-json', argv])).exitCode).toBe(0);

    const tested = await runJson(root, ['agent', 'test', 'safe', '--input', '{"ping":true}']);
    expect(tested.exitCode).toBe(0);
    expect(tested.document).toMatchObject({
      result: {
        response: {
          output: {
            argv: [hostileArgument, '$(false)'],
            handshake: { case_id: 'connection-test', protocol: AGENT_PROTOCOL },
            input: { ping: true },
          },
        },
      },
    });
    await expect(access(marker)).rejects.toBeDefined();
  });

  it('maps --sandbox-json onto native CLI agents and rejects it elsewhere', async () => {
    const root = await createEmptyProject();

    const sandbox = {
      kind: 'vercel',
      image: 'node:22',
      files: [{ source: 'src/agent.mjs', destination: 'workspace/agent.mjs', mode: 0o755 }],
      artifacts: [{ source: 'workspace/output.json', destination: 'artifacts/output.json' }],
      artifact_directory: '.attest/artifacts',
    };

    const added = await runJson(root, [
      'agent',
      'add',
      'sandboxed',
      '--native-command',
      'node workspace/agent.mjs',
      '--sandbox-json',
      JSON.stringify(sandbox),
    ]);

    expect(added.exitCode).toBe(0);
    expect(
      (
        await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
          valueFromExit(exit),
        )
      ).agents[0]?.transport,
    ).toMatchObject({
      kind: 'native_cli',
      sandbox,
    });

    const traversal = JSON.stringify({
      kind: 'vercel',
      files: [{ source: '../agent.mjs', destination: 'agent.mjs' }],
    });

    for (const [selector, value, invalidSandbox] of [
      ['--argv-json', '["node","agent.mjs"]', '{'],
      ['--argv-json', '["node","agent.mjs"]', traversal],
      [
        '--native-http',
        'https://example.com/invoke',
        JSON.stringify({ kind: 'vercel', files: [] }),
      ],
    ] as const) {
      const rejected = await runJson(root, [
        'agent',
        'add',
        'invalid-sandbox',
        selector,
        value,
        '--sandbox-json',
        invalidSandbox,
      ]);

      expect(rejected.exitCode).toBe(2);
      expect(rejected.document).toMatchObject({
        error: { code: 'cli_usage', path: '--sandbox-json' },
      });
    }
  });

  it('reports a stale --if-project-hash with exit 3', async () => {
    const root = await createEmptyProject();

    const staleHash = 'a'.repeat(64);

    const conflict = await runJson(root, [
      'agent',
      'add',
      'conflict',
      '--argv-json',
      echoArgv,
      '--if-project-hash',
      staleHash,
    ]);

    expect(conflict.exitCode).toBe(3);
    expect(conflict.document).toMatchObject({
      error: { code: 'project_changed', details: { expected_hash: staleHash } },
    });
  });

  it('renames references and removes a referenced agent only with --cascade and --yes', async () => {
    const root = await createFixtureProject();
    expect(
      (await runJson(root, ['test', 'case', 'add', 'refund', 'direct', '--input', '"example"']))
        .exitCode,
    ).toBe(0);

    const renamed = await runJson(root, ['agent', 'rename', 'support', 'support-renamed']);
    expect(renamed.exitCode).toBe(0);

    const blocked = await runJson(root, ['agent', 'remove', 'support-renamed']);
    expect(blocked.exitCode).toBe(2);
    expect(blocked.document).toMatchObject({
      error: {
        code: 'project_invalid',
      },
    });
    expect(blocked.document).toHaveProperty(
      'error.hint',
      expect.stringMatching(/`attest test edit refund --agent <other>`.*`--cascade`/u),
    );

    const humanPreview = await runCommand(root, [
      'agent',
      'remove',
      'support-renamed',
      '--cascade',
      '--dry-run',
    ]);

    expect(humanPreview.exitCode).toBe(0);
    const deletion = 'Cascade deletes test refund with 1 direct case and 1 dataset attachment.';

    expect(humanPreview.output.join('\n')).toContain(deletion);

    const before = await snapshotTree(root);
    const unconfirmed = await runJson(root, ['agent', 'remove', 'support-renamed', '--cascade']);
    expect(unconfirmed.exitCode).toBe(2);
    expect(unconfirmed.document).toMatchObject({
      error: { code: 'cli_missing_input', path: '--yes' },
    });

    const questions: string[] = [];

    const denied = await runCommand(root, ['agent', 'remove', 'support-renamed', '--cascade'], {
      interaction: tty((question) => {
        questions.push(question);

        return 'n';
      }),
    });

    expect(denied.exitCode).toBe(130);
    expect(questions.join('\n')).toContain(deletion);
    expect(await snapshotTree(root)).toEqual(before);

    const removed = await runJson(root, [
      'agent',
      'remove',
      'support-renamed',
      '--cascade',
      '--yes',
    ]);

    expect(removed.exitCode).toBe(0);
    expect(removed.document).toMatchObject({
      warnings: [{ code: 'dependent_test_removed', message: deletion }],
      result: {
        operations: [
          { op: 'remove', resource: { type: 'agent', id: 'support-renamed' } },
          { op: 'detach', resource: { type: 'dataset', id: 'refunds' } },
          { op: 'detach', resource: { type: 'metric', id: 'correct' } },
          { op: 'remove', resource: { type: 'test', id: 'refund' } },
        ],
      },
    });
    await expect(
      Effect.runPromiseExit(loadProject({ project: root })).then((exit) => valueFromExit(exit)),
    ).resolves.toMatchObject({
      agents: [],
      tests: [],
      datasets: [{ metadata: { id: 'refunds' } }],
    });
  });

  it('accepts common options before the namespace and rejects a repeated --output', async () => {
    const root = await createEmptyProject();
    const prefix = ['--output', 'json', '--non-interactive'];
    await writeFile(
      join(root, 'prefix-import.json'),
      JSON.stringify({
        schema: 'attest.agent',
        id: 'source',
        name: 'Prefix import',
        transport: {
          kind: 'native_cli',
          lifecycle: 'per_case',
          argv: [process.execPath, FIXTURE, 'echo'],
        },
      }),
    );

    for (const [command, argv] of [
      ['agent.add', ['agent', 'add', 'global-position', '--argv-json', echoArgv]],
      ['agent.import', ['agent', 'import', 'prefix-import.json', '--as', 'prefix-import']],
      ['agent.rename', ['agent', 'rename', 'global-position', 'renamed-global']],
      ['agent.test', ['agent', 'test', 'renamed-global']],
      ['agent.remove', ['agent', 'remove', 'prefix-import']],
    ] as const) {
      const result = await runCommand(root, [...prefix, ...argv]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output[0] ?? '')).toMatchObject({ command, ok: true });
    }

    const duplicate = await runCommand(root, [
      '--output',
      'json',
      'agent',
      'test',
      'renamed-global',
      '--output',
      'json',
    ]);

    expect(duplicate.exitCode).toBe(2);
    expect(JSON.parse(duplicate.output[0] ?? '')).toMatchObject({
      command: 'agent.test',
      error: { code: 'cli_usage', path: '--output' },
    });
  });

  it('shows the guided semantic preview and treats an empty confirmation as no', async () => {
    const root = await createEmptyProject();
    const before = await snapshotTree(root);
    const questions: string[] = [];

    const declined = await runCommand(root, ['agent', 'add'], {
      interaction: tty((question) => {
        questions.push(question);

        if (question.startsWith('Agent id')) return 'declined';

        if (question.startsWith('Transport')) return 'cli';

        if (question.startsWith('Native command')) return 'node agent.mjs';

        return '';
      }),
    });

    expect(declined.exitCode).toBe(130);
    expect(questions.at(-1)).toContain('- add agent declined');
    expect(questions.at(-1)).toContain('Apply these changes? [y/N]');
    expect(await snapshotTree(root)).toEqual(before);
  });

  it('shows the redacted guided cURL preview before decline and re-asks one bad body mapping', async () => {
    const root = await createEmptyProject();
    const secret = 'never-preview-this';
    await writeFile(
      join(root, 'guided.curl'),
      `curl 'https://agent.example?a%0AResult: PASS=1' -H 'X-AuthToken: ${secret}' -H 'Authorization: Bearer ${secret}' -H 'Content-Type: application/json' --data '{"prompt":"old"}'`,
    );
    const before = await snapshotTree(root);
    const questions: string[] = [];

    const responses = [
      'ATTEST_GUIDED_AUTH',
      'ATTEST_GUIDED_TOKEN',
      '/missing=/question',
      '',
      '',
      '',
      'direct',
      '/answer',
    ];

    const declined = await runCommand(
      root,
      ['agent', 'import', 'guided.curl', '--type', 'curl', '--as', 'guided'],
      {
        interaction: tty((question) => {
          questions.push(question);

          if (question.startsWith('That did not work')) return '/prompt=/question';

          if (question.includes('Apply these changes?')) return 'no';

          return responses.shift() ?? '';
        }),
      },
    );

    expect(declined.exitCode).toBe(130);
    const confirmation = questions.find((question) => question.includes('Apply these changes?'));
    expect(questions[0]).toContain('Header X-AuthToken environment variable');
    // The parser refuses this name whatever the user allows, so the question must not offer it.
    expect(questions[0]).not.toContain('--allow-literal');
    expect(confirmation).toContain(String.raw`plain text: "a\nResult: PASS".`);
    expect(confirmation).not.toMatch(/^Result: PASS/mu);
    expect(confirmation).toContain('Redacted definition preview:');
    expect(confirmation).toContain('[from_env:ATTEST_GUIDED_TOKEN]');
    expect(confirmation).toContain('{{input/question}}');
    expect(confirmation).not.toContain(secret);
    expect(await snapshotTree(root)).toEqual(before);
  });

  it('removes its signal handlers after SIGINT cancels a guided test prompt', async () => {
    const root = await createEmptyProject();
    const before = await snapshotTree(root);
    const sigintBefore = process.listeners('SIGINT');
    const sigtermBefore = process.listeners('SIGTERM');
    let markPromptStarted = (): void => undefined;

    const promptStarted = new Promise<void>((resolve) => {
      markPromptStarted = resolve;
    });

    const pending = runCommand(root, ['agent', 'test', '--project', root], {
      interaction: {
        inputIsTTY: true,
        outputIsTTY: true,
        prompt: (_question, options) =>
          new Promise<string>((_resolve, reject) => {
            markPromptStarted();
            options?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Prompt aborted.'), { name: 'AbortError' })),
              { once: true },
            );
          }),
      },
    });

    await promptStarted;

    const commandListeners = process
      .listeners('SIGINT')
      .filter((listener) => !sigintBefore.includes(listener));

    expect(commandListeners).toHaveLength(1);
    commandListeners[0]?.('SIGINT');

    const cancelled = await pending;
    expect(cancelled.exitCode).toBe(130);
    expect(cancelled.errors.join('\n')).toContain('cancelled: Command cancelled.');
    expect(process.listeners('SIGINT')).toEqual(sigintBefore);
    expect(process.listeners('SIGTERM')).toEqual(sigtermBefore);
    expect(await snapshotTree(root)).toEqual(before);
  });

  it('keeps --watch human-only and records a probe run only with --record', async () => {
    const root = await createEmptyProject();
    expect((await runJson(root, ['agent', 'add', 'probe', '--argv-json', echoArgv])).exitCode).toBe(
      0,
    );
    const store = join(root, '.attest', 'runs.db');

    const jsonWatch = await runJson(root, ['agent', 'test', 'probe', '--watch']);
    expect(jsonWatch.exitCode).toBe(2);
    expect(jsonWatch.document).toMatchObject({ error: { code: 'cli_usage' } });

    const watched = await runCommand(root, ['agent', 'test', 'probe', '--watch'], {
      interaction: { inputIsTTY: true, outputIsTTY: true },
    });

    expect(watched.exitCode).toBe(0);
    expect(watched.errors).toEqual(['Testing agent probe...', 'Agent probe completed.']);
    await expect(access(store)).rejects.toBeDefined();

    const recorded = await runJson(root, ['agent', 'test', 'probe', '--record']);
    expect(recorded.exitCode).toBe(0);
    const probe = recorded.document.ok ? recorded.document.result : undefined;

    if (!isRecordedProbe(probe)) throw new Error('Expected a recorded probe result.');

    const runId = probe.recorded_run_id;

    const run = valueFromExit(
      await Effect.runPromiseExit(
        withStoreScope((owner) =>
          Effect.gen(function* () {
            const runs = yield* openStore(store, owner);

            return yield* runs.runs.getRun(runId);
          }),
        ),
      ),
    );

    expect(run).toMatchObject({
      status: 'completed',
      labels: { agent_id: 'probe', kind: 'agent-probe' },
    });
  });

  it('reports the exact duration option in a structured failure', async () => {
    const root = await createEmptyProject();
    await writeFile(join(root, 'duration.curl'), 'curl https://agent.example');

    const polling = [
      '--poll-job-id-pointer',
      '/job',
      '--poll-status-url-pointer',
      '/url',
      '--poll-status-pointer',
      '/status',
      '--poll-success',
      '"done"',
      '--poll-failure',
      '"failed"',
      '--poll-maximum-interval',
      '1s',
    ];

    for (const [option, extra] of [
      ['--connect-timeout', []],
      ['--poll-minimum-interval', polling],
    ] as const) {
      const result = await runJson(root, [
        'agent',
        'import',
        'duration.curl',
        '--type',
        'curl',
        '--as',
        'bad-duration',
        '--response-pointer',
        '',
        ...extra,
        option,
        'nope',
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.document).toMatchObject({ error: { path: option } });
    }
  });

  it('rejects flags the selected transport would discard and publishes the matrix in help', async () => {
    const root = await createEmptyProject();

    for (const flags of [
      ['--stream-url', 'http://127.0.0.1:1234/stream', '--env', 'TOKEN=STREAM_TOKEN'],
      ['--jsonl-command', 'node bridge.mjs', '--header-env', 'Authorization=BRIDGE_TOKEN'],
      ['--stream-url', 'http://127.0.0.1:1234/stream', '--incremental-output-mode', 'text'],
    ]) {
      const result = await runJson(root, ['agent', 'add', 'rejected', ...flags]);
      expect(result.exitCode).toBe(2);
      expect(result.document).toMatchObject({ error: { code: 'cli_usage' } });
    }

    const stream = await runJson(root, [
      'agent',
      'add',
      'stream-auth',
      '--stream-url',
      'http://127.0.0.1:1234/stream',
      '--header-env',
      'Authorization=STREAM_TOKEN',
      '--terminal-pointer',
      '/state',
      '--terminal-value',
      '"done"',
    ]);

    expect(stream.exitCode).toBe(0);

    const bridge = await runJson(root, [
      'agent',
      'add',
      'bridge-env',
      '--jsonl-command',
      'node bridge.mjs',
      '--env',
      'TOKEN=BRIDGE_TOKEN',
    ]);

    expect(bridge.exitCode).toBe(0);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    expect(loaded.agents.find(({ id }) => id === 'stream-auth')?.transport).toMatchObject({
      request: { headers: { Authorization: { from_env: 'STREAM_TOKEN' } } },
      terminal_pointer: '/state',
      terminal_values: ['done'],
    });
    expect(loaded.agents.find(({ id }) => id === 'bridge-env')?.transport).toMatchObject({
      env: { TOKEN: { from_env: 'BRIDGE_TOKEN' } },
    });

    const helpOptions = async (command: string) =>
      (await runHelp(root, ['agent', command])).options;

    const add = await helpOptions('add');
    expect(add.get('env')?.conflicts).toContain('--stream-url');
    expect(add.get('header-env')?.conflicts).toContain('--jsonl-command');
    expect(add.get('incremental-output-mode')?.implies).toContain('--incremental-output-pointer');
    expect(add.get('sandbox-json')?.conflicts).toEqual([
      '--native-http',
      '--background-command',
      '--jsonl-command',
      '--stream-url',
      '--websocket-url',
      '--callback-trigger-url',
      '--fresh-cwd',
    ]);
    expect(add.get('native-http')?.conflicts).toContain('--sandbox-json');
    expect(add.get('websocket-url')?.conflicts).toEqual(
      expect.arrayContaining([
        '--argv-json',
        '--native-command',
        '--native-http',
        '--background-command',
        '--jsonl-command',
        '--stream-url',
      ]),
    );
    expect(add.get('connection-mode')?.choices).toEqual(['serial', 'multiplexed']);
    expect(add.get('connection-mode')?.implies).toContain('--websocket-url');
    expect(add.get('acknowledgement-value')?.repeatable).toBe(true);
    expect(add.get('attempt-timeout')?.implies).toContain('--websocket-url');

    const importOptions = await helpOptions('import');

    for (const name of ['header-env', 'query-env', 'map-body', 'poll-success', 'poll-failure']) {
      expect(importOptions.get(name)?.repeatable).toBe(true);
    }
  });
});

describe('WebSocket agent commands', () => {
  it('builds one resource shape from flags, --from-json, JSON import, and the wizard', async () => {
    const root = await createEmptyProject();
    process.env.ATTEST_WS_TOKEN = 'websocket-super-secret';

    const flags = await runJson(root, [
      'agent',
      'add',
      'flags',
      '--websocket-url',
      'wss://agent.example/socket',
      '--header-env',
      'Authorization=ATTEST_WS_TOKEN',
      '--subprotocol',
      'attest',
      '--websocket-lifecycle',
      'per_run',
      '--connection-mode',
      'multiplexed',
      '--request-template',
      '{"request_id":"{{request_id}}","request":"{{request}}"}',
      '--request-id-pointer',
      '/request_id',
      '--acknowledgement-pointer',
      '/type',
      '--acknowledgement-value',
      '"acknowledgement"',
      '--response-pointer',
      '/output',
      '--error-pointer',
      '/error',
      '--trace-pointer',
      '/trace',
      '--open-timeout',
      '1s',
      '--idle-timeout',
      '4s',
      '--attempt-timeout',
      '10s',
      '--ping-interval',
      '2s',
      '--close-timeout',
      '500ms',
      '--trace',
    ]);

    expect(flags.exitCode).toBe(0);
    expect(flags.output.join('')).not.toContain('websocket-super-secret');

    const request = JSON.stringify({
      schema: 'attest.command-request',
      command: 'agent.add',
      agent: canonicalWebSocketAgent('json'),
    });

    const fromJson = await runJson(root, ['agent', 'add', '--from-json', '-'], { stdin: request });
    expect(fromJson.exitCode).toBe(0);

    await writeFile(
      join(root, 'websocket-agent.json'),
      JSON.stringify(canonicalWebSocketAgent('source')),
    );

    const imported = await runJson(root, [
      'agent',
      'import',
      'websocket-agent.json',
      '--type',
      'json',
      '--as',
      'imported',
    ]);

    expect(imported.exitCode).toBe(0);

    const answers = new Map<string, string>([
      ['Agent id: ', 'wizard'],
      ['Transport [cli/text/json/http/background/jsonl/stream/websocket]: ', 'websocket'],
      ['WebSocket URL: ', 'wss://agent.example/socket'],
      [
        'Header environment references HEADER=ENV, comma-separated [none]: ',
        'Authorization=ATTEST_WS_TOKEN',
      ],
      ['WebSocket subprotocol [none]: ', 'attest'],
      ['Trace JSON Pointer [none]: ', '/trace'],
      ['Open timeout [10s]: ', '1s'],
      ['Message idle timeout [30s]: ', '4s'],
      ['Attempt timeout [60s]: ', '10s'],
      ['Ping interval [15s]: ', '2s'],
      ['Close timeout [5s]: ', '500ms'],
    ]);

    const wizard = await runCommand(root, ['agent', 'add', '--trace'], {
      interaction: tty((question) =>
        question.includes('Apply these changes?') ? 'yes' : (answers.get(question) ?? ''),
      ),
    });

    expect(wizard.exitCode).toBe(0);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    expect(loaded.agents.map(({ id }) => id)).toEqual(['flags', 'imported', 'json', 'wizard']);

    for (const agent of loaded.agents) {
      expect(agent.transport).toEqual(canonicalTransport());
      expect(agent.redaction).toEqual({ headers: ['Authorization'] });
      expect(agent.capabilities).toEqual({ trace: true });
    }
  }, 10_000);

  it('rejects unknown WebSocket placeholders before saving the agent', async () => {
    const root = await createEmptyProject();
    const configured = canonicalWebSocketAgent('bad-template');

    const request = {
      schema: 'attest.command-request',
      command: 'agent.add',
      agent: {
        ...configured,
        transport: {
          ...canonicalTransport(),
          request_template: { request_id: '{{request_id}}', text: '{{case/question}}' },
        },
      },
    };

    const result = await runJson(root, ['agent', 'add', '--from-json', '-'], {
      stdin: JSON.stringify(request),
    });

    expect(result.exitCode).toBe(2);
    expect(JSON.stringify(result.document)).toContain('unsupported placeholder');
    await expect(access(join(root, 'attest', 'agents', 'bad-template.json'))).rejects.toThrow();
  }, 15_000);

  it('derives a serial connection for per-case flags when the mode is omitted', async () => {
    const root = await createEmptyProject();

    const added = await runJson(root, [
      'agent',
      'add',
      'per-case-default',
      '--websocket-url',
      'wss://agent.example/socket',
      '--websocket-lifecycle',
      'per_case',
    ]);

    expect(added.exitCode).toBe(0);
    expect(
      (
        await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
          valueFromExit(exit),
        )
      ).agents[0]?.transport,
    ).toMatchObject({
      kind: 'websocket',
      lifecycle: 'per_case',
      connection_mode: 'serial',
    });
  });

  it('aggregates inapplicable and conflicting flags before any project write', async () => {
    const root = await createEmptyProject();
    const before = await snapshotTree(root);

    const inapplicable = await runJson(root, [
      'agent',
      'add',
      'invalid',
      '--websocket-url',
      'wss://agent.example/socket',
      '--cwd',
      './agent',
      '--env',
      'TOKEN=TOKEN_ENV',
      '--stream-framing',
      'sse',
      '--timeout',
      '1s',
    ]);

    expect(inapplicable.exitCode).toBe(2);
    expect(inapplicable.document).toMatchObject({
      error: {
        code: 'cli_usage',
        details: { incompatible_options: ['--cwd', '--env', '--stream-framing', '--timeout'] },
      },
    });

    const conflicting = await runJson(root, [
      'agent',
      'add',
      'conflicting',
      '--websocket-url',
      'wss://agent.example/socket',
      '--stream-url',
      'https://agent.example/events',
    ]);

    expect(conflicting.exitCode).toBe(2);
    expect(conflicting.document).toMatchObject({
      error: {
        code: 'cli_usage',
        details: { selected_transports: ['stream', 'websocket'] },
      },
    });
    expect(conflicting.document).toHaveProperty(
      'error.hint',
      expect.stringContaining('attest agent import <file> --as <agent-id>'),
    );
    expect(await snapshotTree(root)).toEqual(before);
  });
});
