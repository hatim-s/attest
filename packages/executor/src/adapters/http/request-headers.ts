/** Frames the actual bytes in the request, independent of the authors' HTTP framing headers. */
const frameRequestHeaders = (
  headers: Record<string, string>,
  body: string | undefined,
): Record<string, string> => {
  const framed = Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !['content-length', 'transfer-encoding'].includes(name.toLowerCase()),
    ),
  );

  if (body !== undefined) framed['content-length'] = String(Buffer.byteLength(body));

  return framed;
};

export { frameRequestHeaders };
