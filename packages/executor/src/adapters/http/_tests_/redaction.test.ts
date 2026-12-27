import { isJsonObject } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { parseJson } from '../../../internal/json-value.js';
import { redactEventEvidence, redactTransportText } from '../redaction.js';

describe('transport event redaction', () => {
  it('redacts lowercase percent escapes without changing literal credential casing', () => {
    expect(redactTransportText('token=Secret%2fValue', ['Secret/Value'])).toBe('token=[REDACTED]');
  });

  it('redacts overlapping credentials completely regardless of configuration order', () => {
    expect(
      redactTransportText('token=prefix-sensitive-suffix', ['prefix', 'prefix-sensitive-suffix']),
    ).toBe('token=[REDACTED]');
  });

  it('recompiles secrets when a reused array gains a value', () => {
    const secrets = ['first-secret'];
    expect(redactTransportText('first-secret second-secret', secrets)).toBe(
      '[REDACTED] second-secret',
    );

    secrets.push('second-secret');
    expect(redactTransportText('first-secret second-secret', secrets)).toBe(
      '[REDACTED] [REDACTED]',
    );

    secrets[0] = 'third-secret';
    expect(redactTransportText('first-secret third-secret', secrets)).toBe(
      'first-secret [REDACTED]',
    );
  });

  it('recompiles secrets when a different list of the same length arrives', () => {
    expect(redactTransportText('alpha-secret beta-secret', ['alpha-secret'])).toBe(
      '[REDACTED] beta-secret',
    );
    expect(redactTransportText('alpha-secret beta-secret', ['beta-secret'])).toBe(
      'alpha-secret [REDACTED]',
    );
  });

  it.each([
    ['the token after an auth scheme', 'Bearer hk-fake-AAAA1111', 'hk-fake-AAAA1111'],
    ['a file value without its final newline', 'ff-fake-EEEE5555\n', 'ff-fake-EEEE5555'],
    ['one line of a file', 'first-fake-line\r\nsecond-fake-line\n', 'second-fake-line'],
    ['a token on one line of a file', 'x\nBearer hk-fake-AAAA1111\n', 'hk-fake-AAAA1111'],
  ])('hides %s', (_name, secret, repeated) => {
    expect(redactTransportText(`token ${repeated} accepted`, [secret])).toBe(
      'token [REDACTED] accepted',
    );
  });

  it('hides a derived part from 8 characters and the whole value at any length', () => {
    expect(redactTransportText('is 1234567 ok', ['Bearer 1234567'])).toBe('is 1234567 ok');
    expect(redactTransportText('is 12345678 ok', ['Bearer 12345678'])).toBe('is [REDACTED] ok');
    expect(redactTransportText('pin 4711 ok', ['4711'])).toBe('pin [REDACTED] ok');
  });

  it.each([0, 1, 2, 3, 4, 5])('hides a secret inside base64 at byte offset %i', (offset) => {
    // The question marks and tildes produce the characters that differ in the URL-safe alphabet.
    const secret = 'sk-fake-Zq9/Xy+77"Lk\\pQ8rT??~~>>';
    const payload = Buffer.from(`${'u'.repeat(offset)}${secret}:tail`);

    for (const encoding of ['base64', 'base64url'] as const) {
      const redacted = redactTransportText(payload.toString(encoding), [secret]);
      expect(redacted).toContain('[REDACTED]');

      const visible = redacted
        .split('[REDACTED]')
        .map((part) => Buffer.from(part, encoding).toString('latin1'))
        .join('');

      expect(visible).not.toContain(secret.slice(1, 5));
      expect(visible).not.toContain(secret.slice(-5, -1));
    }
  });

  it('hides a bearer token whose whole header value was base64 encoded', () => {
    const header = Buffer.from('Authorization: Bearer hk-fake-AAAA1111').toString('base64');
    const redacted = redactTransportText(header, ['Bearer hk-fake-AAAA1111']);
    expect(Buffer.from(redacted, 'base64').toString('latin1')).not.toContain('fake');
  });

  it('drops the part of a secret that a stderr cut left at the edge', () => {
    const secrets = ['tt-fake-0123456789ABCDEFGHIJ'];
    expect(redactTransportText('[stderr truncated]\n89ABCDEFGHIJ yyyy', secrets)).toBe(
      '[stderr truncated]\n yyyy',
    );
    expect(redactTransportText('yyyy tt-fake-0123\n[stderr truncated]', secrets)).toBe(
      'yyyy \n[stderr truncated]',
    );
    expect(redactTransportText('yyyy tt-fake-0123', secrets, { cutEnd: true })).toBe('yyyy ');
    expect(redactTransportText('89ABCDEFGHIJ yyyy tt-fake-0123', secrets)).toBe(
      '89ABCDEFGHIJ yyyy tt-fake-0123',
    );
  });

  it('redacts object and array properties', () => {
    const redacted = redactEventEvidence(
      { own: { token: 'own-secret' }, items: [{ token: 'array-secret' }, 'item-secret'] },
      ['/own/token', '/items/0/token', '/items/1'],
      [],
    );

    expect(redacted).toBe(
      '{"own":{"token":"[REDACTED]"},"items":[{"token":"[REDACTED]"},"[REDACTED]"]}',
    );
  });

  it('redacts schema-valid prototype-named own JSON properties', () => {
    const value = parseJson(
      '{"constructor":"constructor-secret","prototype":"prototype-secret","__proto__":"proto-secret","nested":{"constructor":{"prototype":{"__proto__":"deep-secret"}}}}',
    );

    const redacted = parseJson(
      redactEventEvidence(
        value,
        ['/constructor', '/prototype', '/__proto__', '/nested/constructor/prototype/__proto__'],
        [],
      ),
    );

    if (!isJsonObject(redacted)) throw new Error('Expected redacted object');
    expect(Object.hasOwn(redacted, 'constructor')).toBe(true);
    expect(redacted['constructor']).toBe('[REDACTED]');
    expect(Object.hasOwn(redacted, 'prototype')).toBe(true);
    expect(redacted['prototype']).toBe('[REDACTED]');
    expect(Object.hasOwn(redacted, '__proto__')).toBe(true);
    expect(redacted['__proto__']).toBe('[REDACTED]');
    const nested = redacted['nested'];

    if (nested === undefined || !isJsonObject(nested)) throw new Error('Expected nested object');
    const constructor = nested['constructor'];

    if (constructor === undefined || !isJsonObject(constructor))
      throw new Error('Expected constructor object');
    const prototype = constructor['prototype'];

    if (prototype === undefined || !isJsonObject(prototype))
      throw new Error('Expected prototype object');
    expect(Object.hasOwn(prototype, '__proto__')).toBe(true);
    expect(prototype['__proto__']).toBe('[REDACTED]');
  });

  it.each([
    '/__proto__/toString',
    '/constructor/prototype/polluted',
    '/items/0/__proto__/polluted',
    '/items/constructor/prototype/polluted',
  ])('ignores inherited pointer %s without mutating prototypes', (pointer) => {
    expect(redactEventEvidence({ items: [{}] }, [pointer], [])).toBe('{"items":[{}]}');
    expect(Object.prototype.toString.call({})).toBe('[object Object]');
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    expect(Object.hasOwn(Array.prototype, 'polluted')).toBe(false);
  });
});
