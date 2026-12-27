/** Letters and digits that follow a prefix below in every token its issuer hands out. */
const TOKEN_BODY = '[A-Za-z0-9]{16}';

/** Prefixes that issuers put on their tokens so that a scanner can recognise a leaked one. */
const TOKEN_PREFIXES = [
  'gh[oprsu]_',
  'github_pat_',
  'gl(?:pat|dt|ptt|rt|soat)[-_]?',
  '[rs]k_(?:live|test)_',
  'whsec_',
  'sk[-_](?:[a-z0-9]+-)*',
  'A[KS]IA',
  'AIza',
  'xox[a-z]-(?:[0-9]+-)*',
  'npm_',
  'pypi-',
  'hf_',
  'gsk_',
  'r8_',
  'ntn_',
  'glsa_',
  'lin_api_',
  'dop_v1_',
  'dckr_pat_',
  'figd_',
  'sbp_',
  'shp(?:at|ca|pa|ss)_',
  'xai-',
] as const;

/** A known prefix with a token behind it. */
const PREFIXED_TOKEN = `(?:${TOKEN_PREFIXES.join('|')})${TOKEN_BODY}`;

/**
 * Text that is a token and neither a name nor an ordinary setting: a known prefix with a token
 * behind it, a long run that mixes letters and digits, or a long hex number. `npm_config_registry`
 * and `http_proxy` do not match, because a separator breaks the run behind the prefix.
 */
const TOKEN_PATTERN = [
  PREFIXED_TOKEN,
  '(?=[A-Za-z]*[0-9])(?=[0-9]*[A-Za-z])[A-Za-z0-9]{24,}$',
  '[0-9A-Fa-f]{32,}$',
].join('|');

const TOKEN_TEXT = new RegExp(`^(?:${TOKEN_PATTERN})`, 'u');

/** Decides whether a value a user typed as plain text looks like a credential. */
const looksLikeToken = (value: string): boolean => TOKEN_TEXT.test(value.trim());

/** Stands for text that Tasdiq does not print or store. */
const REDACTED = '[REDACTED]';

/** What an address, an assignment or an authorization value has and a name does not. */
const CREDENTIAL_CARRIER = /[=?@]|:\/\/|^(?:basic|bearer)\s/iu;

/** A run id mixes capitals and digits as a token does, but it is public and errors must name it. */
const RUN_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

/**
 * Returns what a person typed where a name or a number belongs, for an error that repeats it. Text
 * in the wrong place can be a pasted secret or a URL with one, and errors end up in CI logs.
 */
const redactTyped = (text: string): string =>
  !RUN_ID.test(text) && (looksLikeToken(text) || CREDENTIAL_CARRIER.test(text)) ? REDACTED : text;

const CASE_ID_TOKEN = new RegExp(`^${PREFIXED_TOKEN}`, 'u');

/**
 * Returns a case id that a person typed, for an error that repeats it. Imported cases often have a
 * hash as their id, which only a known prefix tells from a token.
 */
const redactTypedCaseId = (id: string): string =>
  /^[a-z][a-z0-9-]*$/u.test(id) && !CASE_ID_TOKEN.test(id) ? id : redactTyped(id);

export { REDACTED, TOKEN_PATTERN, looksLikeToken, redactTyped, redactTypedCaseId };
