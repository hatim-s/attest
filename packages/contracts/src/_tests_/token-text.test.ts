import { describe, expect, it } from 'vitest';

import { redactTyped, redactTypedCaseId } from '../index.js';

describe('redactTyped', () => {
  it.each([
    `sk-proj-${'Secret12'.repeat(4)}`,
    'https://example.com/chat',
    'API_KEY=hunter2',
    'user:password@example.com',
    'Bearer hunter2',
  ])('hides %j, which can hold a credential', (text) => {
    expect(redactTyped(text)).toBe('[REDACTED]');
  });

  // A run id is as long and as mixed as a token, and an error about a run has to name it.
  it.each(['refund-policy', 'My Test', '01ARZ3NDEKTSV4RRFFQ69G5FAV', '2.5'])('keeps %j', (text) => {
    expect(redactTyped(text)).toBe(text);
  });
});

it('keeps a case id that is a hash and hides a token in its place', () => {
  const hash = 'b1946ac92492d2347c6235b4d2611184';
  expect(redactTypedCaseId(hash)).toBe(hash);
  expect(redactTypedCaseId(hash.toUpperCase())).toBe('[REDACTED]');
  expect(redactTypedCaseId(`sk-proj-${hash}`)).toBe('[REDACTED]');
});
