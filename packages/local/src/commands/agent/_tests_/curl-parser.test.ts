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

  it('adds a bound header and query value that the saved request does not have', () => {
    const parsed = parseCurlCommand(`curl 'https://api.example.test/run?locale=en'`, {
      headerSecrets: { 'X-Api-Key': 'ATTEST_API_TOKEN' },
      querySecrets: { api_key: 'ATTEST_QUERY_TOKEN' },
    });

    expect(parsed.request.headers).toEqual({ 'X-Api-Key': { from_env: 'ATTEST_API_TOKEN' } });
    expect(parsed.request.query).toEqual({
      locale: 'en',
      api_key: { from_env: 'ATTEST_QUERY_TOKEN' },
    });
  });

  it('imports JSON and cookie flags without retaining captured credentials', () => {
    const source = `curl -N https://example.test -b "sid=discard-this" --json '{"stream":true}'`;

    const parsed = parseCurlCommand(source, {
      headerSecrets: { Cookie: 'ATTEST_COOKIE' },
      bearerEnv: 'ATTEST_BEARER',
    });

    expect(parsed.request).toMatchObject({
      headers: {
        Cookie: { from_env: 'ATTEST_COOKIE' },
        Authorization: { from_env: 'ATTEST_BEARER', scheme: 'Bearer' },
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: { stream: true },
      body_encoding: 'json',
    });
    expect(JSON.stringify(parsed)).not.toContain('discard-this');
    expect(importError(() => parseCurlCommand(source)).message).toContain('-b');
    expect(
      importError(() => parseCurlCommand('curl --user captured https://example.test')).message,
    ).toContain('--user');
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

  it('reports all unsupported proxy, multipart, file, redirect, and auth flags', () => {
    expect(
      diagnostics(() =>
        parseCurlCommand(
          'curl --proxy http://proxy --form x=y --data-binary @body --upload-file file --location --user a:b https://example.test',
        ),
      ),
    ).toEqual(['--proxy', '--form', '--upload-file', '--location', '--user']);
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

  it.each(['passwd', 'credential', 'credentials', 'password', 'token'])(
    'refuses a body field %s even when it is allowed or mapped, and never suggests a mapping',
    (name) => {
      const options = {
        allowLiterals: [name],
        placeholders: [{ targetPointer: `/${name}`, inputPointer: '/value' }],
      };

      for (const request of [
        `-d '{"${name}":"FAKE"}'`,
        `-H 'Content-Type: application/x-www-form-urlencoded' -d '${name}=FAKE'`,
      ]) {
        const error = importError(() =>
          parseCurlCommand(`curl https://a.test ${request}`, options),
        );

        expect(error.diagnostics).toEqual([`unsafe_body_field:${name}`]);
        expect(error.hint).toContain('Delete this field');
        expect(error.hint).toContain('--header-env NAME=VARIABLE');
        expect(error.hint).not.toContain('--map-body');
      }
    },
  );

  it('says what to do with a raw body that may hold a credential', () => {
    const error = importError(() =>
      parseCurlCommand("curl https://a.test -H 'Content-Type: text/plain' -d 'my token FAKE'"),
    );

    expect(error.diagnostics).toEqual(['unsafe_raw_body']);
    expect(error.hint).toContain('--header-env NAME=VARIABLE');
    expect(error.hint).not.toContain('FAKE');
  });

  it('escapes a field name in the mapping it suggests, so the suggestion works', () => {
    const headers = "-H 'Content-Type: application/x-www-form-urlencoded'";

    for (const command of [
      `curl https://a.test -d '{"a/sort_key":"FAKE"}'`,
      `curl https://a.test ${headers} -d 'a%2Fsort_key=FAKE'`,
    ]) {
      const hint = importError(() => parseCurlCommand(command)).hint ?? '';
      const [, target, input] = /--map-body ([^=]+)=(\S+)\.$/u.exec(hint) ?? [];
      const mapping = { targetPointer: target ?? '', inputPointer: input ?? '' };

      expect(
        JSON.stringify(parseCurlCommand(command, { placeholders: [mapping] }).request.body),
      ).toContain('{{input/a~1sort_key}}');
    }
  });

  it('names an unbound credential as the command spells it', () => {
    expect(
      importError(() => parseCurlCommand("curl https://a.test -H 'X-AuthToken: FAKE'")).credential,
    ).toEqual({ kind: 'header', name: 'X-AuthToken', literalAllowed: false });
    expect(
      importError(() => parseCurlCommand("curl 'https://a.test?sort:key=FAKE'")).credential,
    ).toEqual({ kind: 'query', name: 'sort:key', literalAllowed: true });
  });

  it.each(['jwt', 'pwd', 'sig', 'id_jwt', 'userPwd', 'x-sig-v2'])(
    'refuses the captured query value %s unless it is allowed',
    (name) => {
      const command = `curl 'https://a.test?${name}=FAKE'`;
      expect(importError(() => parseCurlCommand(command)).credential?.literalAllowed).toBe(true);
      expect(parseCurlCommand(command, { allowLiterals: [name] }).request.query).toEqual({
        [name]: 'FAKE',
      });
    },
  );

  it.each(['Bearer', 'basic'])('treats any header with a %s value as a credential', (scheme) => {
    const command = `curl https://a.test -H 'Authentication: ${scheme} FAKE'`;

    const error = importError(() =>
      parseCurlCommand(command, { allowLiterals: ['Authentication'] }),
    );

    expect(error.credential).toMatchObject({ name: 'Authentication', literalAllowed: false });
    expect(`${error.message}${error.hint}`).not.toContain('FAKE');
  });

  it('keeps ordinary words that only contain a credential name', () => {
    expect(
      parseCurlCommand(
        `curl 'https://a.test?monkey=1&author=2&design=3' -H 'X-Turkey: 4' -d '{"key":"x"}'`,
      ).request,
    ).toMatchObject({
      query: { monkey: '1', author: '2', design: '3' },
      headers: { 'X-Turkey': '4' },
      body: { key: 'x' },
    });
  });

  it('keeps a value the user allows, a mapped body field and ordinary names', () => {
    expect(
      parseCurlCommand(
        `curl 'https://a.test?key=theme&monkeys=2' -H 'Idempotency-Key: 1' -d '{"sort_key":"name"}'`,
        {
          allowLiterals: ['KEY', 'idempotency-key', 'sort_key'],
        },
      ).request,
    ).toMatchObject({
      headers: { 'Idempotency-Key': '1' },
      query: { key: 'theme', monkeys: '2' },
      body: { sort_key: 'name' },
    });
    expect(
      parseCurlCommand(`curl https://a.test -d '{"sort_key":"x"}'`, {
        placeholders: [{ targetPointer: '/sort_key', inputPointer: '/key' }],
      }).request.body,
    ).toEqual({ sort_key: '{{input/key}}' });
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

  it('keeps a placeholder in the path of the URL', () => {
    expect(
      parseCurlCommand("curl 'https://example.test/orders/{{input/id}}?lang=en'").request,
    ).toMatchObject({ url: 'https://example.test/orders/{{input/id}}', query: { lang: 'en' } });
  });

  it('accepts safe data files and preserves raw --data-binary bytes', () => {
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
    ).toEqual(['file_body:request.json']);
    expect(
      parseCurlCommand('curl https://example.test --data-binary @request.json', {
        bodyFile: { path: 'request.json', text: '{"prompt":"hello"}\r\n' },
      }).request,
    ).toMatchObject({ body: '{"prompt":"hello"}\r\n', body_encoding: 'raw' });
  });
});
