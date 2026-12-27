/** Request placeholders accept an optional RFC 6901 pointer after the document name. */
const REQUEST_PLACEHOLDER_SOURCE = String.raw`\{\{(?<root>input|request)(?<pointer>(?:/(?:(?!\}\})[^~/]|~[01])*)*)\}\}`;

type RequestPlaceholder = { slot: string; root: string; pointer: string; index: number };

/** Finds supported slots in order, retaining their source positions for interpolation. */
const requestPlaceholders = (template: string): RequestPlaceholder[] => {
  const slots: RequestPlaceholder[] = [];

  for (const match of template.matchAll(new RegExp(REQUEST_PLACEHOLDER_SOURCE, 'gu'))) {
    const { root, pointer } = match.groups ?? {};

    if (root !== undefined && pointer !== undefined && match.index !== undefined)
      slots.push({ slot: match[0], root, pointer, index: match.index });
  }

  return slots;
};

/** Checks whether supported request placeholders can insert case input. */
const hasCaseInputPlaceholder = (template: string): boolean =>
  requestPlaceholders(template).some(
    ({ root, pointer }) =>
      root === 'input' || pointer === '' || pointer === '/input' || pointer.startsWith('/input/'),
  );

/** Recognizes unsupported or incomplete placeholders without exposing their text. */
const hasUnknownRequestPlaceholder = (template: string): boolean =>
  template.replaceAll(new RegExp(REQUEST_PLACEHOLDER_SOURCE, 'gu'), '').includes('{{');

export {
  hasCaseInputPlaceholder,
  requestPlaceholders,
  hasUnknownRequestPlaceholder,
  type RequestPlaceholder,
};
