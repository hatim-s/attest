import { Command } from 'commander';
import { describe, expect, it } from 'vitest';

import { nameTypedInput, toCallerPath } from '../caller-path.js';

/** Parses one line of a command like `test add`, which builds its request from flags. */
const parseLeaf = (argv: readonly string[]): Command =>
  new Command('add')
    .argument('[test-id]')
    .option('--agent <agent-id>')
    .option('--metric <metric-id...>')
    .option('--cases <file>')
    .option('--map <mapping...>')
    .option('--http <url>')
    .option('--readiness-tcp <url>')
    .option('--input <json>')
    .option('--turn <json>', '', (value: string, previous: string[] = []) => [...previous, value])
    .option('--timeout <duration>')
    .option('--from-json <file>')
    .action(() => undefined)
    .parse([...argv], { from: 'user' });

describe('caller path', () => {
  it.each([
    ['/test/id', '<test-id>'],
    ['/test/agent_id', '--agent'],
    ['/test/metrics/1/metric_id', '--metric'],
    ['/case_import/source', '--cases'],
    ['/import/mapping/0', '--map'],
    ['/agent/transport/url', '--http'],
    ['/agent/transport/timeout_ms', '--timeout'],
    ['/schema', undefined],
    ['--agent', '--agent'],
    ['<test-id>', '<test-id>'],
  ])('names what filled %s', (pointer, expected) => {
    const leaf = parseLeaf(['smoke', '--http', 'https://example.com']);

    expect(toCallerPath(pointer, leaf)).toBe(expected);
  });

  it('uses the field around a URL when several flags take one', () => {
    const leaf = parseLeaf(['--http', 'http://a', '--readiness-tcp', 'http://b']);

    expect(toCallerPath('/agent/transport/readiness/url', leaf)).toBe('--readiness-tcp');
  });

  it('names the field inside the JSON of a flag, also when another flag has its name', () => {
    const pointers = ['/case/story/turns/1/input', '/case/story/turns/1/$&'];
    const leaf = parseLeaf(['--input', '1', '--turn', '{}', '--turn', '{}']);

    const error = nameTypedInput(
      {
        code: 'cli_usage',
        message: `${pointers[0]} is missing.`,
        path: pointers[0],
        retryable: false,
        details: { diagnostics: pointers.map((path) => ({ message: 'Missing key', path })) },
      },
      leaf,
    );

    expect(error).toMatchObject({
      message: '/input in --turn number 2 is missing.',
      path: '--turn',
      details: {
        diagnostics: [
          { path: '--turn', location: '/input in --turn number 2' },
          { path: '--turn', location: '/$& in --turn number 2' },
        ],
      },
    });
  });

  it('keeps the pointer when the request came from a file', () => {
    expect(toCallerPath('/test/agent_id', parseLeaf(['--from-json', 'request.json']))).toBe(
      '/test/agent_id',
    );
  });
});
