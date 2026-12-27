/**
 * Quotes a value for a printed command when the shell would split or expand it. A word that starts
 * with `~` is a home folder, and zsh reads one that starts with `=` as the path of a program.
 */
const shellWord = (value: string): string =>
  /^(?![~=])[\w./~=-]+$/u.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`;

export { shellWord };
