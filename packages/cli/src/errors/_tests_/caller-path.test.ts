import { Command } from 'commander';
import { describe, expect, it } from 'vitest';

import { toCallerPath } from '../caller-path.js';

/** Parses one line of a command like `test add`, which builds its request from flags. */
const parseLeaf = (argv: readonly string[]): Command =>
  new Command('add')
    .argument('[test-id]')
    .option('--agent <agent-id>')
    .option('--metric <metric-id...>')
    .option('--cases <file>')
    .option('--map <mapping...>')
    .option('--http <url>')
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

  it('keeps the pointer when the request came from a file', () => {
    expect(toCallerPath('/test/agent_id', parseLeaf(['--from-json', 'request.json']))).toBe(
      '/test/agent_id',
    );
  });
});
