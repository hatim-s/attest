import { ShellWordsError, splitShellWords } from './shell-words.js';

/** A captured header or query value that needs an environment binding. It never holds the value. */
type UnboundCurlCredential = {
  kind: 'header' | 'query';
  /** The name as the cURL command spells it, because its case decides how it is read. */
  name: string;
  /** False when `--allow-literal` cannot keep the value. */
  literalAllowed: boolean;
};

/** A cURL import failure with machine-readable diagnostic codes for the CLI. */
class CurlImportError extends Error {
  readonly diagnostics: string[];
  /** Names the flag that fixes this failure. It never holds a captured value. */
  readonly hint: string | undefined;
  readonly credential: UnboundCurlCredential | undefined;

  constructor(
    message: string,
    diagnostics: readonly string[],
    options: { hint?: string; credential?: UnboundCurlCredential } = {},
  ) {
    super(message);
    this.name = 'CurlImportError';
    this.diagnostics = [...diagnostics];
    this.hint = options.hint;
    this.credential = options.credential;
  }
}

/** Parser diagnostics a user can fix by re-entering `--map-body` values. */
const CURL_MAPPING_DIAGNOSTICS: ReadonlySet<string> = new Set([
  'invalid_form_target',
  'invalid_input_pointer',
  'invalid_target_pointer',
  'missing_body',
  'missing_target_pointer',
  'raw_body_mapping',
]);

const SHELL_WORDS_MESSAGES = {
  shell_control: 'The cURL input contains shell control syntax.',
  shell_expansion: 'The cURL input contains shell expansion.',
  unclosed_quote: 'The cURL input contains an unclosed quote.',
} as const;

/** Tokenizes a cURL command as inert data and rejects every shell control construct. */
const tokenizeCurl = (source: string): string[] => {
  try {
    return splitShellWords(source, { rejectShellControl: true });
  } catch (error: unknown) {
    if (!(error instanceof ShellWordsError)) throw error;
    throw new CurlImportError(SHELL_WORDS_MESSAGES[error.problem], [error.problem]);
  }
};

/** Reads the value after a flag, rejecting a missing value or another flag in its place. */
const optionValue = (tokens: readonly string[], index: number, flag: string): string => {
  const value = tokens[index + 1];

  if (value === undefined || value.startsWith('-')) {
    throw new CurlImportError(`cURL option ${flag} is missing its value.`, [
      `missing_value:${flag}`,
    ]);
  }

  return value;
};

export {
  CURL_MAPPING_DIAGNOSTICS,
  CurlImportError,
  optionValue,
  tokenizeCurl,
  type UnboundCurlCredential,
};
