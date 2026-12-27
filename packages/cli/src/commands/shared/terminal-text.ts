/**
 * Every control character, plus the bidirectional overrides that can reorder how a line reads. A
 * terminal obeys escape sequences wherever they come from, so a project name or an agent's message
 * could otherwise change the window title, hide output or overwrite an earlier line.
 */
const UNSAFE_CHARACTER = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

/** Colour and style codes. Agents print them in ordinary stderr, and dropping them loses no text. */
const STYLE_SEQUENCE = /\u001b\[[\d;:]*m/gu;

/** Shows a character as `\u001b`, which is also how JSON spells it. */
const escapeCharacter = (character: string): string =>
  String.raw`\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;

/**
 * Makes untrusted text safe to print. Line breaks and tabs stay, so whole messages and rendered
 * blocks keep their layout. Escaped JSON output still decodes to the original text.
 */
const toTerminalText = (text: string): string =>
  text
    .replace(STYLE_SEQUENCE, '')
    .replaceAll('\r\n', '\n')
    .replace(UNSAFE_CHARACTER, (character) =>
      character === '\n' || character === '\t' ? character : escapeCharacter(character),
    );

/** Makes one untrusted value safe inside a line: a name with a line break cannot fake a new line. */
const toTerminalLine = (text: string): string =>
  text.replace(STYLE_SEQUENCE, '').replace(UNSAFE_CHARACTER, escapeCharacter);

/**
 * Makes a message of several lines safe under a label. Later lines are indented, so agent text
 * cannot pass for a line Attest printed, such as `Result: PASS`.
 */
const toTerminalBlock = (text: string): string => toTerminalText(text).replaceAll('\n', '\n  ');

export { toTerminalBlock, toTerminalLine, toTerminalText };
