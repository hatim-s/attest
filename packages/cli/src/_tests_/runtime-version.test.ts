import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { supportsRuntimeVersion } from '../runtime-version.js';

const manifest: unknown = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);

describe('supported runtime versions', () => {
  it.each([
    ['node', '20.19.0', false],
    ['node', '22.14.0', false],
    ['node', '22.15.0', true],
    ['node', '22.22.0', true],
    ['node', '23.0.0', false],
    ['node', '23.3.9', false],
    ['node', '23.4.0', true],
    ['node', '24.0.0', true],
    ['bun', '1.3.99', false],
    ['bun', '1.4.0', true],
    ['bun', '2.0.0', true],
  ] as const)('checks %s %s', (runtime, version, supported) => {
    expect(manifest).toHaveProperty(['engines', runtime], expect.any(String));
    // SAFETY: The assertion above checks the selected engine range in the manifest.
    const { engines } = manifest as { engines: Record<typeof runtime, string> };
    expect(supportsRuntimeVersion(version, engines[runtime])).toBe(supported);
  });
});
