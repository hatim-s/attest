import { describe, expect, it } from 'vitest';

import { toTerminalBlock, toTerminalLine, toTerminalText } from '../terminal-text.js';

const TITLE = '\u001b]0;PWNED\u0007';

describe('terminal text', () => {
  it('shows control characters instead of sending them to the terminal', () => {
    expect(toTerminalText(`a${TITLE}\r\u007f\u009b2J\u202e`)).toBe(
      String.raw`a\u001b]0;PWNED\u0007\u000d\u007f\u009b2J\u202e`,
    );
    expect(toTerminalText('Größe\t→ 日本語 🎉\nnext')).toBe('Größe\t→ 日本語 🎉\nnext');
  });

  it('keeps an untrusted line break from starting a line of its own', () => {
    expect(toTerminalLine('name\nResult: PASS')).toBe(String.raw`name\u000aResult: PASS`);
    expect(toTerminalBlock('failed\nResult: PASS')).toBe('failed\n  Result: PASS');
  });

  it('drops colours without leaving their codes in the text', () => {
    expect(toTerminalText('\u001b[1;31mError\u001b[0m: boom\r\nat x')).toBe('Error: boom\nat x');
    expect(toTerminalLine('\u001b[31mred\u001b[m')).toBe('red');
    expect(toTerminalText('\u001b[2J')).toBe(String.raw`\u001b[2J`);
  });

  it('leaves JSON output with the same meaning', () => {
    const value = { text: `${TITLE}\u007f\u009b` };
    expect(JSON.parse(toTerminalText(JSON.stringify(value, undefined, 2)))).toEqual(value);
  });
});
