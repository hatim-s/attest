/** Quotes a value for a printed command when the shell would split or expand it. */
const shellWord = (value: string): string =>
  /^[\w./~=-]+$/u.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`;

export { shellWord };
