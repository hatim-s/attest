/**
 * Loads `node:sqlite` without its experimental warning, which would open the stderr of every
 * command that reads a run. Node.js emits it while the module loads, and this load is synchronous,
 * so the replacement sees no other code's warnings. Any other warning passes through. Returns
 * undefined on a runtime without the module.
 */
const loadNodeSqlite = (): typeof import('node:sqlite') | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'emitWarning');

  // A preload script can define `emitWarning` some other way; the warning then stays.
  if (descriptor?.configurable !== true) return process.getBuiltinModule('node:sqlite');
  const forward = process.emitWarning.bind(process);

  const emitWarning = (warning: string | Error, type?: string, code?: string): void => {
    if (type === 'ExperimentalWarning' && String(warning).startsWith('SQLite ')) return;
    forward(warning, type, code);
  };

  Object.defineProperty(process, 'emitWarning', { ...descriptor, value: emitWarning });

  try {
    return process.getBuiltinModule('node:sqlite');
  } finally {
    Object.defineProperty(process, 'emitWarning', descriptor);
  }
};

export { loadNodeSqlite };
