import { execFileSync } from 'node:child_process';
import { cp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  changeResultSchema,
  cliHelpSchema,
  isJsonArray,
  isJsonObject,
  isNumber,
  isString,
  parseWithSchema,
  parseWithSchemaSync,
  type JsonValue,
} from '@tasdiq/contracts';
import { expect, it, onTestFinished } from 'vitest';

import { createEmptyProject, runJson, temporaryDirectory } from './support/cli-test-support.js';

const AGENT = `
import { readFileSync } from 'node:fs';
const { input, protocol } = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify({ protocol, output: input }));`;

/** Replies only when the mapped fields arrive, as an API that checks its request does. */
const MAPPED_AGENT = `
import { readFileSync } from 'node:fs';
const { question, first } = JSON.parse(readFileSync(0, 'utf8'));
if (!question || !first) process.exit(1);
console.log(question);`;

const OTLP = {
  resourceSpans: [
    {
      scopeSpans: [
        {
          spans: [
            {
              traceId: '0123456789abcdef0123456789abcdef',
              spanId: '0123456789abcdef',
              name: 'chat',
              startTimeUnixNano: '1700000000000000000',
              endTimeUnixNano: '1700000001000000000',
            },
          ],
        },
      ],
    },
  ],
};

const FILES = new Map([
  ['agent.mjs', AGENT],
  ['mapped.mjs', MAPPED_AGENT],
  ['cases.json', JSON.stringify([{ id: 'greeting', input: 'yes', expected: 'yes' }])],
  ['more.json', JSON.stringify([{ id: 'refusal', input: 'no', expected: 'yes' }])],
  ['otlp.json', JSON.stringify(OTLP)],
  ['metric.json', '{"schema":"tasdiq.metric","id":"tone","name":"Tone","definition":{}}'],
  [
    'fixture.json',
    JSON.stringify({
      schema: 'tasdiq.metric-test-fixture',
      expected_pass: true,
      case: { id: 'greeting', input: 'yes', expected: 'yes' },
      output: 'yes',
      trace: null,
    }),
  ],
]);

/** Fills in what a suggested command leaves open: a file, and a test that exists or a new one. */
const fillIn = (suggestion: string): string =>
  suggestion
    .replace('test add <test-id>', 'test add suggested')
    .replace('<test-id>', 'smoke')
    .replace('<file>', 'more.json');

/** Splits a command as a shell does, where single quotes keep a word together. */
const words = (text: string): string[] =>
  [...text.matchAll(/(?:'[^']*'|[^\s'])+/gu)].map(([word]) => word.replaceAll("'", ''));

/** One command of every kind, in an order that leaves each the resources it needs. */
const COMMANDS: readonly (readonly string[])[] = [
  words('metric add exact --preset output-equals --value "yes"'),
  ['agent', 'add', 'support', '--argv-json', JSON.stringify([process.execPath, './agent.mjs'])],
  words('agent test support --input hello --record'),
  [
    ...words('agent add wrapped --stdout text --argv-json'),
    JSON.stringify([process.execPath, './mapped.mjs']),
    ...words(
      `--stdin '{"question":"{{input/question}}","first":"{{input/history/0/text}}","last":"{{input/history/-1/text}}"}'`,
    ),
  ],
  words('agent import request.curl --as web-api --map-body /question=/question'),
  words('metric add tone --preset output-contains --value "yes"'),
  words('metric test exact --fixture fixture.json'),
  words('test add smoke --agent support --metric exact --cases cases.json'),
  words('test add empty --agent support --metric exact'),
  words('metric add calm --preset output-contains --value "yes"'),
  words('test edit smoke --name Smoke'),
  words('test case add smoke extra --input yes --expected no'),
  words('test case import empty more.json'),
  words('test case list smoke'),
  words('test case show smoke extra'),
  words('test case rename smoke extra spare'),
  words('test dataset add smoke notes'),
  words('test dataset import smoke more.json --as faq'),
  words('test dataset detach smoke faq'),
  words('test dataset attach smoke faq'),
  words('test dataset rename faq questions'),
  words('list agents'),
  words('list tests'),
  words('list datasets'),
  words('list metrics'),
  words('show agent support'),
  words('show test smoke'),
  words('show dataset questions'),
  words('show metric exact'),
  words('eval run smoke'),
  words('eval run smoke --baseline latest --junit junit.xml'),
  words('list runs'),
  words('show run latest --cases all'),
  words('show case greeting --test smoke'),
  words('diff <first-run-id> latest'),
  words('report latest'),
  words('trace convert otlp.json'),
  words('project show'),
  words('project validate'),
  words('project sync --yes'),
  words('project list'),
  words('project unregister demo'),
  words('project register'),
  words('schema list'),
  words('schema print agent'),
  words('errors'),
  words('test dataset detach smoke questions'),
  words('test dataset remove questions --yes'),
  words('test case remove smoke spare --yes'),
  words('test remove empty --yes'),
  words('metric add brief --preset output-contains --value "yes"'),
  words('test rename smoke checks'),
  words('metric rename tone voice'),
  words('metric remove voice --yes'),
  words('agent rename support helper'),
  words('agent remove helper --cascade --yes'),
];

/** Commands whose result this file does not read, and why. */
const NOT_COVERED = new Map([
  ['web', 'serves until it is stopped'],
  ['help', 'its document has its own schema'],
  ['init', 'an alias'],
  ['project.init', 'every test starts with it'],
  ['eval.cancel', 'its result has its own schema and needs a run in progress'],
  ['metric.import', 'returns the same change result as metric add'],
]);

/** Values under these names belong to the project under test, or have a format of their own. */
const FOREIGN_FIELDS = new Set([
  'definition_preview',
  'expected',
  'input',
  'output',
  'preview',
  'raw_excerpt',
  'trace',
]);

/** What a value tells about the name of its field. */
const VALUE_RULES: readonly {
  applies: (value: JsonValue, name: string) => boolean;
  name: RegExp;
}[] = [
  { applies: (value) => isString(value) && /^\d{4}-\d\d-\d\dT/u.test(value), name: /_at$/u },
  {
    applies: (value) => isString(value) && /^[0-9a-f]{64}$/u.test(value),
    name: /_hash(_before|_after)?$/u,
  },
  {
    applies: (value) => isString(value) && /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(value),
    name: /^id$|_id$/u,
  },
  {
    applies: (value) => isString(value) && value.startsWith(tmpdir()),
    name: /^root$|^file$|_path$/u,
  },
  {
    applies: (value, name) => isNumber(value) && /duration|elapsed|latency|timeout/u.test(name),
    name: /_ms$/u,
  },
];

/** The names one thing had before every command agreed on one. */
const RETIRED_NAME = /^(suite|config_hash$|base_|key$|metric_name$|case_name$)/u;

/** `report` counts what its file leaves out, so it has the total in place of the list. */
const hasList = (value: Record<string, JsonValue>, list: string): boolean =>
  isJsonArray(value[list]) || isNumber(value[`total_${list}`]);

/** Lists every field of a result that breaks a naming rule of `docs/cli/index.md`. */
const namingProblems = (value: JsonValue, path = ''): string[] => {
  if (isJsonArray(value)) return value.flatMap((item) => namingProblems(item, `${path}[]`));

  if (!isJsonObject(value)) return [];

  return Object.entries(value).flatMap(([name, field]) => {
    const at = `${path}.${name}`;

    const broken =
      !/^[a-z][a-z0-9_]*$/u.test(name) ||
      RETIRED_NAME.test(name) ||
      (name.startsWith('omitted_') && !hasList(value, name.slice('omitted_'.length))) ||
      VALUE_RULES.some((rule) => rule.applies(field, name) && !rule.name.test(name));

    return [
      ...(broken ? [`${at} = ${JSON.stringify(field).slice(0, 80)}`] : []),
      // `schema` is either the id of a document or a whole JSON Schema.
      ...(FOREIGN_FIELDS.has(name) || name === 'schema' ? [] : namingProblems(field, at)),
    ];
  });
};

/** Checks what `list`, `show` and the changing commands return besides their field names. */
const contractProblems = (command: string, result: JsonValue): string[] => {
  if (!isJsonObject(result)) return ['the result is not an object'];

  if (isJsonArray(result.items))
    return [
      ...(isString(result.resource_type) ? [] : ['a list without resource_type']),
      ...(result.items.some((item) => isJsonObject(item) && 'schema' in item)
        ? ['a list item that claims a schema']
        : []),
    ];

  if (/(^|\.)show$/u.test(command) && command !== 'project.show')
    return 'resource_type' in result && 'resource' in result
      ? []
      : ['show without resource_type and resource'];

  if (!('committed' in result)) return [];
  const parsed = parseWithSchema(changeResultSchema, result);

  return parsed.ok ? [] : [`not a change result: ${JSON.stringify(parsed.error.issues)}`];
};

/** Serves a JSON API that answers under `/answer`, and closes it when the test ends. */
const startApi = async (): Promise<number> => {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end('{"answer":"yes"}');
  }).listen(0, '127.0.0.1');

  onTestFinished(() => void server.close());
  await once(server, 'listening');
  const address = server.address();

  if (address === null || isString(address)) throw new Error('Expected a TCP port.');

  return address.port;
};

const createProject = async (): Promise<string> => {
  const root = await createEmptyProject();

  for (const [name, text] of FILES) await writeFile(join(root, name), text);
  await writeFile(
    join(root, 'request.curl'),
    `curl http://127.0.0.1:${await startApi()}/ask --json '{"question":"old"}'`,
  );

  return root;
};

/** Lets a real shell read a suggested command and returns the words that `tasdiq` would get. */
const readByShell = (command: string): string[] =>
  execFileSync('sh', ['-c', `tasdiq() { printf '%s\\0' "$@"; }\n${command}`], { encoding: 'utf8' })
    .split('\0')
    .slice(0, -1);

/** Runs a suggested command as printed, on a copy of the project, so it changes nothing here. */
const followSuggestion = async (root: string, suggestion: string): Promise<string[]> => {
  if (!suggestion.startsWith('tasdiq ')) return [`${suggestion}: does not start with tasdiq`];

  const argv = readByShell(fillIn(suggestion));
  const copy = join(await temporaryDirectory('tasdiq-next-command-'), 'demo');
  await cp(root, copy, { recursive: true });
  const { document, exitCode } = await runJson(copy, argv);

  // A failing verdict still means the command itself was right.
  return document.ok ? [] : [`${suggestion}: exit ${exitCode}, ${document.error.message}`];
};

it('names every result field by the rules, and suggests only commands that run', async () => {
  const root = await createProject();
  const problems: string[] = [];
  const covered = new Set(NOT_COVERED.keys());
  const suggestions = new Set<string>();

  let firstRunId = '';

  for (const line of COMMANDS) {
    const argv = line.map((word) => (word === '<first-run-id>' ? firstRunId : word));
    const { document } = await runJson(root, argv);
    const typed = argv.join(' ');

    if (!document.ok) {
      problems.push(`${typed}: ${JSON.stringify(document.error)}`);
      continue;
    }

    const { command, result } = document;
    covered.add(command);

    if (firstRunId === '' && isJsonObject(result) && isString(result.run_id))
      firstRunId = result.run_id;

    problems.push(
      ...[...namingProblems(result), ...contractProblems(command, result)].map(
        (problem) => `${typed}: ${problem}`,
      ),
    );

    const next = isJsonObject(result) ? result.next_command : undefined;

    if (!isString(next) || suggestions.has(next)) continue;
    suggestions.add(next);
    problems.push(...(await followSuggestion(root, next)));
  }

  expect(problems).toEqual([]);
  // One per branch of `nextCommand`, so each of them ran.
  expect([...suggestions]).toEqual(
    expect.arrayContaining([
      'tasdiq agent add --help',
      'tasdiq agent test support --input hello',
      `tasdiq agent test wrapped --input '{"question":"hello","history":[{"text":"hello"},{"text":"hello"}]}'`,
      `tasdiq agent test web-api --input '{"question":"hello"}'`,
      'tasdiq eval run smoke',
      'tasdiq list agents',
      'tasdiq list datasets',
      'tasdiq list metrics',
      'tasdiq list tests',
      'tasdiq test add <test-id> --agent support --metric tone --cases <file>',
      'tasdiq test case import empty <file>',
      'tasdiq test dataset attach <test-id> faq',
      'tasdiq test edit <test-id> --add-metric calm',
      'tasdiq test edit smoke --add-metric brief',
    ]),
  );

  const { document } = await runJson(root, ['help']);
  const help = parseWithSchemaSync(cliHelpSchema, document.ok ? document.result : undefined);

  const commands = (help.commands ?? []).map(({ usage }) =>
    usage
      .replace(/ [[<].*$/u, '')
      .split(' ')
      .slice(1)
      .join('.'),
  );

  // Cloud commands answer from a server, so their own tests read those results.
  expect(
    commands.filter((command) => !command.startsWith('cloud.') && !covered.has(command)),
  ).toEqual([]);
}, 120_000);
