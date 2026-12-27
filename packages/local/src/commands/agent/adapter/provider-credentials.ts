/** Variables the Anthropic and OpenAI SDKs read a credential from when Attest calls a provider. */
const PROVIDER_CREDENTIAL_VARIABLES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'OPENAI_ADMIN_KEY',
] as const;

/** Lists the provider credentials that are set. A provider error can repeat the key it rejected. */
const providerCredentials = (): string[] =>
  PROVIDER_CREDENTIAL_VARIABLES.flatMap((name) => process.env[name] || []);

export { providerCredentials };
