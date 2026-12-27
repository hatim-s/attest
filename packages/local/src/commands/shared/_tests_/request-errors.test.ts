import { describe, expect, it } from 'vitest';

import { invalidRequest } from '../invalid-request.js';
import { missingResources } from '../resource-lookup.js';

const invalidId = { code: 'Filter', message: 'must be a lowercase slug' } as const;

describe('request errors', () => {
  it('names a bad id and the id it could be', () => {
    const error = invalidRequest({
      command: 'test.add',
      document: { test: { id: 'My Test' } },
      issues: [{ ...invalidId, path: ['test', 'id'] }],
    });

    expect(error).toMatchObject({
      message: '"My Test" is not a valid test id.',
      path: '/test/id',
    });
    expect(error.hint).toContain('like my-test. Put the display name in --name.');

    const run = invalidRequest({
      command: 'eval.run',
      document: { baseline_run_id: '' },
      issues: [{ ...invalidId, path: ['baseline_run_id'] }],
    });

    expect(run).toMatchObject({
      code: 'resource_not_found',
      message: 'Run "" was not found.',
      path: '/baseline_run_id',
    });
  });

  it('says that a field does not belong instead of judging its value', () => {
    const issues = [{ code: 'UnexpectedKey', message: 'Unexpected key' } as const];

    const reject = (field: string, value: string) =>
      invalidRequest({
        command: 'eval.run',
        document: { [field]: value },
        issues: issues.map((issue) => ({ ...issue, path: [field] })),
      });

    expect(reject('test_id', 'smoke').message).toBe('/test_id is not a field of this request.');
    expect(reject('run_id', 'latest').message).toBe('/run_id is not a field of this request.');
  });

  it('suggests the closest existing id and lists at most ten', () => {
    const available = Array.from({ length: 12 }, (_, index) => `test-${index}`);

    expect(missingResources('test', ['smokee'], { available: ['faq', 'smoke'] })).toMatchObject({
      message: 'Test smokee was not found.',
      hint: 'Did you mean `smoke`? Existing tests: faq, smoke.',
      details: { suggestions: ['smoke'] },
    });

    const several = missingResources('test', ['a', 'b'], { available });
    expect(several.message).toBe('The tests a, b were not found.');
    expect(several.hint).toContain('test-9, and 2 more.');
  });
});
