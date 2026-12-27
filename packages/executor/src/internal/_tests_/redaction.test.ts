import { isJsonObject } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { parseJson } from '../json-value.js';
import { BoundedHead, BoundedTail } from '../bounded-text.js';
import { markCut } from '../cut-text.js';
import {
  boundSecretValues,
  redactCutText,
  redactEventEvidence,
  redactSecretJson,
  redactTransportText,
} from '../redaction.js';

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
    ['a file value without its final newline', 'ff-fake-EEEE5555\n', 'ff-fake-EEEE5555'],
    ['one line of a file', 'first-fake-line\r\nsecond-fake-line\n', 'second-fake-line'],
  ])('hides %s', (_name, secret, repeated) => {
    expect(redactTransportText(`token ${repeated} accepted`, [secret])).toBe(
      'token [REDACTED] accepted',
    );
  });

  it('splits a bound value only after a known scheme name', () => {
    const token = 'hk-fake-AAAA1111';

    for (const scheme of ['Bearer', 'basic', 'Token', 'ApiKey', 'Digest'])
      expect(boundSecretValues(`${scheme} ${token}`)).toEqual([`${scheme} ${token}`, token]);

    expect(boundSecretValues(`x\nBearer ${token}\n`)).toContain(token);
    expect(boundSecretValues('Bearer 1234567')).toEqual(['Bearer 1234567']);
    expect(boundSecretValues('refund processed')).toEqual(['refund processed']);
    // A value that redaction hides for its field name only is never split at all.
    expect(redactTransportText('Your refund was processed.', ['refund processed'])).toBe(
      'Your refund was processed.',
    );
  });

  it('hides a value below 8 characters only as a whole word, without its encodings', () => {
    expect(redactTransportText('Refunds take 31 days, not 1 day', ['1'])).toBe(
      'Refunds take 31 days, not [REDACTED] day',
    );
    expect(redactTransportText('debugging in debug mode', ['debug'])).toBe(
      'debugging in [REDACTED] mode',
    );
    expect(redactTransportText('pin_4711 4711é "4711"', ['4711\n'])).toBe(
      'pin_4711 4711é "[REDACTED]"',
    );
    expect(redactTransportText(JSON.stringify('a\n4711\tb'), ['4711'])).toBe(
      String.raw`"a\n[REDACTED]\tb"`,
    );
    const encoded = Buffer.from('4711').toString('hex');
    expect(redactTransportText(encoded, ['4711'])).toBe(encoded);
    expect(redactTransportText('x12345678x', ['12345678'])).toBe('x[REDACTED]x');
  });

  it('never matches inside a marker and hides overlapping secrets completely', () => {
    expect(redactTransportText('fake-secret-1 E D', ['fake-secret-1', 'E', 'D'])).toBe(
      '[REDACTED] [REDACTED] [REDACTED]',
    );
    expect(redactTransportText('xabcdefgh12345678', ['xabcdefg', 'abcdefgh12345678'])).toBe(
      '[REDACTED]',
    );
  });

  it('hides a JSON number that spells a bound value', () => {
    expect(
      redactSecretJson({ pin: 12345678, near: 123456789, short: 4711 }, ['12345678', '4711']),
    ).toEqual({ pin: '[REDACTED]', near: 123456789, short: 4711 });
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
    const redacted = redactTransportText(header, boundSecretValues('Bearer hk-fake-AAAA1111'));
    expect(Buffer.from(redacted, 'base64').toString('latin1')).not.toContain('fake');
  });

  it('drops the part of a secret that a cut left at the edge', () => {
    const secrets = ['tt-fake-0123456789ABCDEFGHIJ'];
    const text = '89ABCDEFGHIJ yyyy tt-fake-0123';
    expect(redactCutText({ text, cut: 'start' }, secrets).text).toBe(' yyyy tt-fake-0123');
    expect(redactCutText({ text, cut: 'end' }, secrets).text).toBe('89ABCDEFGHIJ yyyy ');
    expect(redactCutText({ text, cut: undefined }, secrets).text).toBe(text);
  });

  it('hides a whole secret at a cut edge that also begins or continues another one', () => {
    const cut = 'end';
    expect(
      redactCutText({ text: 'x fake-pass-1-lon', cut }, ['fake-pass-1', 'fake-pass-1-long']).text,
    ).toBe('x ');
    expect(
      redactCutText({ text: 'x fake-SECRET-AB', cut }, ['fake-SECRET-AB', 'ABcdefgh']).text,
    ).toBe('x [REDACTED]');
  });

  it('leaves no part of a secret when the cut splits one of its characters', () => {
    const secret = 'päßwörd-FAKE-ü-0123456789';
    const written = Buffer.from(`log ${secret} end`);
    const splitCharacter = Buffer.byteLength('log päßwörd-FAKE-') + 1;
    const head = new BoundedHead(splitCharacter);

    for (const byte of written) head.append(Uint8Array.of(byte));
    const read = head.read();

    if (read === undefined) throw new Error('Expected retained text.');
    expect(markCut(redactCutText(read, [secret]))).toBe('log \n[stderr truncated]');

    const tail = new BoundedTail(19 + Buffer.byteLength('-0123456789 end') + 1);
    tail.append(written);
    const newest = tail.read();

    if (newest === undefined) throw new Error('Expected retained text.');
    expect(markCut(redactCutText(newest, [secret]))).toBe('[stderr truncated]\n end');
  });

  it('counts received bytes, so invalid ones neither hide a cut nor fake one', () => {
    const head = new BoundedHead(4096);
    head.append(Buffer.alloc(4000, 0xff));
    expect(head.read()).toEqual({ text: '\uFFFD'.repeat(4000), cut: undefined });
    head.append(Buffer.alloc(200, 0xff));
    expect(head.read()).toEqual({ text: '\uFFFD'.repeat(4096), cut: 'end' });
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
