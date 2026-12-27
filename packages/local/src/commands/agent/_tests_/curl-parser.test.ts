import { describe, expect, it } from 'vitest';

import { parseCurlCommand } from '../curl-parser.js';
import { CurlImportError } from '../curl-tokenizer.js';

const importError = (operation: () => void): CurlImportError => {
  try {
    operation();
  } catch (error: unknown) {
    if (error instanceof CurlImportError) return error;
    throw error;
  }

  throw new Error('Expected cURL import to fail.');
};

/** Captures stable parser diagnostics without ever snapshotting the hostile source text. */
const diagnostics = (operation: () => void): string[] => importError(operation).diagnostics;

describe('safe cURL parser', () => {
  it('parses strict request data and replaces selected body fields with typed placeholders', () => {
    const parsed = parseCurlCommand(
      'curl \'https://api.example.test/v1/run?locale=en\' -X POST -H \'Content-Type: application/json\' --data-raw \'{"prompt":"literal","count":2}\'',
      { placeholders: [{ targetPointer: '/prompt', inputPointer: '/question' }] },
    );

    expect(parsed.request).toEqual({
      url: 'https://api.example.test/v1/run',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      query: { locale: 'en' },
      body: { prompt: '{{input/question}}', count: 2 },
      body_encoding: 'json',
    });
  });

  it('converts sensitive header and query captures to references without previewing values', () => {
    const secret = 'must-never-be-returned';

    const parsed = parseCurlCommand(
      `curl 'https://api.example.test/run?api_key=${secret}' -H 'Authorization: Bearer ${secret}'`,
      {
        headerSecrets: { Authorization: 'ATTEST_API_TOKEN' },
        querySecrets: { api_key: 'ATTEST_QUERY_TOKEN' },
      },
    );

    expect(parsed.request.headers).toEqual({ Authorization: { from_env: 'ATTEST_API_TOKEN' } });
    expect(parsed.request.query).toEqual({ api_key: { from_env: 'ATTEST_QUERY_TOKEN' } });
    expect(JSON.stringify(parsed.preview)).not.toContain(secret);
  });

  it('rejects shell syntax and command substitution before parsing any flags', () => {
    expect(diagnostics(() => parseCurlCommand('curl https://example.test; touch /tmp/x'))).toEqual([
      'shell_control',
    ]);
    expect(diagnostics(() => parseCurlCommand('curl "$(printenv TOKEN)"'))).toEqual([
      'shell_expansion',
    ]);
    expect(diagnostics(() => parseCurlCommand('curl `printenv TOKEN`'))).toEqual([
      'shell_expansion',
    ]);
  });

  it('reports all unsupported proxy, multipart, file, binary, redirect, and auth flags', () => {
    expect(
      diagnostics(() =>
        parseCurlCommand(
          'curl --proxy http://proxy --form x=y --data-binary @body --upload-file file --location --user a:b https://example.test',
        ),
      ),
    ).toEqual(['--proxy', '--form', '--data-binary', '--upload-file', '--location', '--user']);
  });

  it('rejects sensitive literals, duplicate headers/query values, methods, URLs, and bodies', () => {
    expect(
      diagnostics(() =>
        parseCurlCommand("curl https://example.test -H 'Authorization: Bearer unsafe'"),
      ),
    ).toEqual(['unsafe_header:authorization']);
    expect(
      diagnostics(() =>
        parseCurlCommand(`curl https://example.test --data '{"api_token":"unsafe"}'`),
      ),
    ).toEqual(['unsafe_body_field:api_token']);
    expect(
      diagnostics(() =>
        parseCurlCommand("curl 'https://example.test?a=1&a=2' -H 'X-A: 1' -H 'x-a: 2'"),
      ),
    ).toEqual(['duplicate_header:x-a']);
    expect(
      diagnostics(() =>
        parseCurlCommand('curl -X POST -X PUT -d {} -d {} https://one.test https://two.test'),
      ),
    ).toEqual(['ambiguous_method', 'ambiguous_body', 'ambiguous_url']);
  });

  it.each([
    ["'https://a.test/x?key=AIzaFAKE'", '--query-env key=KEY'],
    ["https://a.test -H 'Ocp-Apim-Subscription-Key: FAKE'", 'Key=OCP_APIM_SUBSCRIPTION_KEY'],
    ["https://a.test -H 'X-Auth-Key: FAKE'", '--header-env X-Auth-Key=X_AUTH_KEY'],
    ["https://a.test -H 'x-functions-key: FAKE'", 'x-functions-key=X_FUNCTIONS_KEY'],
    ["https://a.test -H 'X-Auth: FAKE'", '--header-env X-Auth=X_AUTH'],
    ["'https://a.test?X-Amz-Signature=FAKE'", 'X-Amz-Signature=X_AMZ_SIGNATURE'],
    [`https://a.test -d '{"a":[{"access_key":"FAKE"}]}'`, '--map-body /a/0/access_key=/access_key'],
    [`https://a.test -d '{"auth":{"user":"u","pass":"FAKE"}}'`, '--allow-literal auth'],
    ["https://a.test -d 'q=1&key=FAKE'", '--allow-literal key'],
    [
      "https://a.test -H 'Content-Type: application/x-www-form-urlencoded' -d 'q=1&key=FAKE'",
      '--map-body /key=/key',
    ],
  ])('refuses the literal in %s and shows the flag that maps it', (request, flag) => {
    const error = importError(() => parseCurlCommand(`curl ${request}`));
    expect(error.hint).toContain(flag);
    expect(`${error.message}${error.hint}${error.diagnostics.join()}`).not.toContain('FAKE');
  });

  it.each(['passwd', 'credential', 'credentials'])('always refuses a body field %s', (name) => {
    expect(
      diagnostics(() =>
        parseCurlCommand(`curl https://a.test -d '{"${name}":"FAKE"}'`, { allowLiterals: [name] }),
      ),
    ).toEqual([`unsafe_body_field:${name}`]);
  });

  it('keeps a value the user allows, a mapped body field and ordinary names', () => {
    expect(
      parseCurlCommand(
        `curl 'https://a.test?key=theme&monkeys=2' -H 'Idempotency-Key: 1' -d '{"sort_key":"name","key":"x"}'`,
        {
          allowLiterals: ['KEY', 'idempotency-key', 'sort_key'],
        },
      ).request,
    ).toMatchObject({
      headers: { 'Idempotency-Key': '1' },
      query: { key: 'theme', monkeys: '2' },
      body: { sort_key: 'name', key: 'x' },
    });
    expect(
      parseCurlCommand(`curl https://a.test -d '{"key":"x"}'`, {
        placeholders: [{ targetPointer: '/key', inputPointer: '/key' }],
      }).request.body,
    ).toEqual({ key: '{{input/key}}' });
  });

  it('says that a name every run refuses cannot be allowed', () => {
    const error = importError(() =>
      parseCurlCommand("curl https://a.test -H 'Authorization: FAKE'", {
        allowLiterals: ['Authorization'],
      }),
    );

    expect(error.hint).toContain('--header-env Authorization=AUTHORIZATION');
    expect(error.hint).toContain('--allow-literal does not apply');
  });

  it('preserves raw/form bytes and applies explicit form-field mappings', () => {
    expect(
      parseCurlCommand(
        "curl https://example.test -H 'Content-Type: text/plain' --data-raw 'hello world'",
      ).request,
    ).toMatchObject({ body: 'hello world', body_encoding: 'raw' });
    expect(
      parseCurlCommand(
        "curl https://example.test -H 'Content-Type: application/x-www-form-urlencoded' --data 'prompt=hello%20world&mode=fast'",
      ).request,
    ).toMatchObject({
      body: 'prompt=hello%20world&mode=fast',
      body_encoding: 'raw',
    });
    expect(
      parseCurlCommand(
        "curl https://example.test -H 'Content-Type: application/x-www-form-urlencoded' --data 'prompt=old&mode=fast'",
        { placeholders: [{ targetPointer: '/prompt', inputPointer: '/question' }] },
      ).request,
    ).toMatchObject({
      body: 'prompt={{input/question}}&mode=fast',
      body_encoding: 'raw',
    });
  });

  it('accepts a separately resolved file body and never treats binary upload flags as data', () => {
    expect(
      diagnostics(() => parseCurlCommand('curl https://example.test --data @request.json')),
    ).toEqual(['file_body:request.json']);
    expect(
      parseCurlCommand('curl https://example.test --data @request.json', {
        bodyFile: { path: 'request.json', text: '{"prompt":"hello"}' },
      }).request,
    ).toMatchObject({ body: { prompt: 'hello' }, body_encoding: 'json' });
    expect(
      diagnostics(() => parseCurlCommand('curl https://example.test --data-binary @request.json')),
    ).toEqual(['--data-binary']);
  });
});
