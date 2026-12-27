/** Checks the caret and lower-bound alternatives declared in the CLI manifest. */
const supportsRuntimeVersion = (version: string, range: string): boolean =>
  range.split(' || ').some((clause) => {
    const minimum = clause.replace(/^(?:\^|>=)/, '');

    if (clause.startsWith('^') && version.split('.')[0] !== minimum.split('.')[0]) return false;

    return version.localeCompare(minimum, 'en', { numeric: true }) >= 0;
  });

export { supportsRuntimeVersion };
