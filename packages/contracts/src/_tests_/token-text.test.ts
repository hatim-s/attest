import { describe, expect, it } from 'vitest';

import { redactTyped } from '../index.js';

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
