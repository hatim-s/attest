/** Request placeholders accept an optional RFC 6901 pointer after the document name. */
const REQUEST_PLACEHOLDER_SOURCE = String.raw`\{\{(?<root>input|request)(?<pointer>(?:/(?:(?!\}\})[^~/]|~[01])*)*)\}\}`;

/** Checks whether supported request placeholders can insert case input. */
const hasCaseInputPlaceholder = (template: string): boolean => {
  const placeholders = new RegExp(REQUEST_PLACEHOLDER_SOURCE, 'gu');

  for (const match of template.matchAll(placeholders)) {
    const { root, pointer } = match.groups ?? {};

    if (
      root === 'input' ||
      pointer === '' ||
      pointer === '/input' ||
      pointer?.startsWith('/input/')
    )
      return true;
  }

  return false;
};

/** Detects an unsupported or incomplete placeholder left after known slots are removed. */
const hasUnknownRequestPlaceholder = (template: string): boolean =>
  template.replaceAll(new RegExp(REQUEST_PLACEHOLDER_SOURCE, 'gu'), '').includes('{{');

export { REQUEST_PLACEHOLDER_SOURCE, hasCaseInputPlaceholder, hasUnknownRequestPlaceholder };
