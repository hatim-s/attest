import { expect, it } from 'vitest';

import { toSingleLine } from '../single-line.js';

it('drops terminal codes and keeps a bracket that starts the next line', () => {
  expect(toSingleLine('\u001B[31mred\u001B[0m\n[REDACTED]\r\n[31 days]')).toBe(
    'red [REDACTED] [31 days]',
  );
});
