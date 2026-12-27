/** Whether a one-line reason already holds an error message in full, whatever its line breaks. */
const quotesMessage = (reason: string, message: string): boolean =>
  reason.includes(message.replaceAll(/\s+/gu, ' ').trim());

export { quotesMessage };
