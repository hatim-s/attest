import { errnoCode } from './errno-code.js';

const REFUSED = 'refused the connection. Check that the server is running and the port is right';

const UNRESOLVED = 'could not be resolved. Check the host name and your network';

const UNREACHABLE = 'cannot be reached from this machine';

const CLOSED = 'closed the connection before it finished its answer';

const UNTRUSTED = 'sent a TLS certificate that was not accepted';

/** Node and Bun report the same failure under different codes. */
const FAILURES: ReadonlyMap<string, string> = new Map([
  ['ECONNREFUSED', REFUSED],
  ['ConnectionRefused', REFUSED],
  ['ENOTFOUND', UNRESOLVED],
  ['EAI_AGAIN', UNRESOLVED],
  ['FailedToOpenSocket', UNREACHABLE],
  ['ENETUNREACH', UNREACHABLE],
  ['EHOSTUNREACH', UNREACHABLE],
  ['ECONNRESET', CLOSED],
  ['ConnectionClosed', CLOSED],
  ['UND_ERR_SOCKET', CLOSED],
  ['EPIPE', CLOSED],
  ['CERT_HAS_EXPIRED', UNTRUSTED],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', UNTRUSTED],
  ['ERR_TLS_CERT_ALTNAME_INVALID', UNTRUSTED],
  ['SELF_SIGNED_CERT_IN_CHAIN', UNTRUSTED],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', UNTRUSTED],
]);

/**
 * Says why a request failed in terms the caller can act on. Only the error code and the host are
 * shown, because a foreign message can repeat request data. `fetch` keeps the code in its cause.
 */
const describeNetworkFailure = (label: string, cause: unknown, host?: string): string => {
  const code = errnoCode(cause) ?? (cause instanceof Error ? errnoCode(cause.cause) : undefined);

  if (code === undefined)
    return host === undefined ? `${label}.` : `${label}. ${host} gave no usable answer.`;

  const failure = FAILURES.get(code);

  return failure === undefined
    ? `${label} (${code}).`
    : `${label} (${code}). ${host ?? 'The server'} ${failure}.`;
};

export { describeNetworkFailure };
