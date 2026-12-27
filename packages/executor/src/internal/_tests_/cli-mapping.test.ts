import { AGENT_PROTOCOL, type AgentRequest, type MappedCliMapping } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { decodeCliStdout, materializeCli, parseCliOutput } from '../cli-mapping.js';

const request: AgentRequest = {
  protocol: AGENT_PROTOCOL,
  run_id: '01J9ZK7Q2M5X8W4V3T2R1QPN0M',
  case_id: 'mapped',
  input: { question: 'a; b', object: { id: 5 } },
};

const argv = ['python3', 'bot.py'];

const text: MappedCliMapping = {
  stdout: 'text',
};

describe('mapped CLI', () => {
  it('renders inputs as individual argv entries and preserves JSON types in stdin templates', () => {
    const command = [...argv, '{{input/question}}', 'data={{input/object}}'];
    const mapping = { ...text, stdin: { data: '{{input/object}}' } };

    expect(materializeCli(command, request, mapping)).toEqual({
      command: ['python3', 'bot.py', 'a; b', 'data={"id":5}'],
      stdin: '{"data":{"id":5}}',
    });
    expect(materializeCli(argv, request, text).stdin).toBe('{"question":"a; b","object":{"id":5}}');
    expect(materializeCli(argv, { ...request, input: 'hello\n' }, text).stdin).toBe('hello\n');
    expect(materializeCli(command, request, { ...text, stdin: 'fixed text' }).stdin).toBe(
      'fixed text',
    );
    expect(() => materializeCli(['cli', '{{input/missing}}'], request, text)).toThrow(
      '{{input/missing}}',
    );
  });

  it('prefers a trailing formatted document and ignores primitive log lines', () => {
    const json: MappedCliMapping = { stdout: 'json' };
    const document = { answer: 'real answer', tags: ['a', 'b'] };

    expect(parseCliOutput(`loading\n${JSON.stringify(document, null, 2)}\n`, json)).toMatchObject({
      output: document,
    });
    expect(parseCliOutput('loading\n{"result":1}\ntrue\n', json)).toMatchObject({
      output: { result: 1 },
    });
    expect(parseCliOutput('true', json)).toMatchObject({ output: true });
  });

  it('reports the offset of malformed UTF-8 on stdout', () => {
    expect(() => decodeCliStdout(Buffer.from([0x61, 0x62, 0xff]))).toThrow(
      'stdout is not UTF-8 at byte offset 2',
    );
  });

  it('accepts a native envelope after a startup banner', () => {
    const reply = { protocol: AGENT_PROTOCOL, output: 'hello' };

    expect(parseCliOutput(`[dotenv] loading\n${JSON.stringify(reply)}\nready`)).toEqual(reply);
    expect(() => parseCliOutput('startup\n{"answer":"wrong"}')).toThrow('Expected one JSON');
  });

  it('extracts text, result, trace and remote errors from stdout', () => {
    const json: MappedCliMapping = {
      stdout: 'json',
      extraction: { result_pointer: '/result', error_pointer: '/failure', trace_pointer: '/trace' },
    };

    expect(parseCliOutput(' hi \n', text)).toEqual({ protocol: AGENT_PROTOCOL, output: 'hi' });
    expect(
      parseCliOutput('log line\n{"result":1}\n{"result":2,"trace":{"spans":[]}}\n', json),
    ).toEqual({ protocol: AGENT_PROTOCOL, output: 2, trace: { spans: [] } });
    expect(parseCliOutput('{"failure":{"code":"bad","message":"could not answer"}}', json)).toEqual(
      { protocol: AGENT_PROTOCOL, error: { code: 'bad', message: 'could not answer' } },
    );
    expect(() => parseCliOutput('{"other":1}', json)).toThrow('/result');
    expect(() => parseCliOutput(' \n', text)).toThrow('stdout was empty');
  });
});
