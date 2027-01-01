import * as Effect from 'effect/Effect';
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { valueFromExit } from '../../../internal/effect-exit.js';
import {
  createFolder,
  failureOf,
  removeProjects,
  SCRIPT,
  writeFiles,
} from '../../_tests_/support/metric-project.js';
import { buildCloudMetrics, type MetricBuild } from '../index.js';

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeProjects();
});

const build = async (root: string): Promise<MetricBuild> => {
  const [result] = valueFromExit(await Effect.runPromiseExit(buildCloudMetrics(root, [SCRIPT])));

  return result!;
};

/** Builds a project that has the given script and files. */
const buildScript = async (source: string, files: Record<string, string> = {}) =>
  build(await createFolder({ [SCRIPT]: source, ...files }));

/** The files of a package whose entry point has this source. */
const packageFiles = (name: string, source: string, manifest = {}) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({
    name,
    version: '1.0.0',
    main: 'index.js',
    ...manifest,
  }),
  [`node_modules/${name}/index.js`]: source,
});

describe('what a metric can import', () => {
  it('bundles helpers, data and packages into code that gives the same result', async () => {
    const root = await createFolder({
      [SCRIPT]: `
        import { readFileSync } from 'node:fs';
        import { inspect } from 'bun';
        import { words } from 'text-tools';
        import {
          weigh, // the project's own helper
        } from './lib/weigh.ts';
        console.log(inspect(weigh(words(readFileSync(0, 'utf8')))));
      `,
      'tasdiq/metrics/code/lib/weigh.ts': `
        import weights from './weights.json';
        import rubric from './rubric.txt';
        export const weigh = (words: string[]) => words.length * weights.word + rubric.length;
        export const unusedHelper = () => 'unused-helper-code';
      `,
      'tasdiq/metrics/code/lib/weights.json': '{ "word": 2 }',
      'tasdiq/metrics/code/lib/rubric.txt': 'be kind',
      ...packageFiles(
        'text-tools',
        "export const words = (text) => text.split(' '); export const other = () => 'unused-package-code';",
        { type: 'module' },
      ),
    });

    const result = await build(root);
    await writeFiles(root, { 'built.js': result.code });

    const run = (path: string) =>
      execFileSync('bun', [path], { cwd: root, encoding: 'utf8', input: 'one two three' });

    expect(run('built.js')).toBe(run(SCRIPT));
    expect(result.code).not.toMatch(/unused-(?:helper|package)-code/u);
    expect(result).toMatchObject({
      projectFiles: [
        'tasdiq/metrics/code/lib/rubric.txt',
        'tasdiq/metrics/code/lib/weigh.ts',
        'tasdiq/metrics/code/lib/weights.json',
        SCRIPT,
      ],
      linkedFiles: [],
      packages: ['text-tools'],
    });
  });

  it.each([
    ['ts', 'export default 5 as number;'],
    ['js', 'export default 5;'],
    ['mjs', 'export default 5;'],
    ['json', '5'],
    ['txt', '5'],
  ])('loads a .%s file without configuration', async (extension, contents) => {
    const file = `tasdiq/metrics/code/value.${extension}`;

    const root = await createFolder({
      [SCRIPT]: `import value from './value.${extension}'; console.log(Number(value));`,
      [file]: contents,
    });

    const result = await build(root);
    await writeFiles(root, { 'built.js': result.code });

    expect(execFileSync('bun', ['built.js'], { cwd: root, encoding: 'utf8' })).toBe('5\n');
    expect(result.projectFiles).toContain(file);
  });

  it('includes a workspace package and lists its files', async () => {
    const workspace = await createFolder({
      [`apps/bot/${SCRIPT}`]: "import { shared } from '@acme/shared'; console.log(shared);",
      'packages/shared/package.json': JSON.stringify({ name: '@acme/shared', main: 'index.ts' }),
      'packages/shared/index.ts': "export { shared } from './value.ts';",
      'packages/shared/value.ts': "export const shared = 'shared-value';",
    });

    await mkdir(join(workspace, 'node_modules/@acme'), { recursive: true });
    await symlink('../../packages/shared', join(workspace, 'node_modules/@acme/shared'));

    const result = await build(join(workspace, 'apps/bot'));

    expect(result.code).toContain('shared-value');
    expect(result).toMatchObject({
      projectFiles: [SCRIPT],
      linkedFiles: ['../../packages/shared/index.ts', '../../packages/shared/value.ts'],
      packages: ['@acme/shared'],
    });
  });

  it('follows a package through files that only pass on imports', async () => {
    const result = await buildScript("import { value } from 'outer'; console.log(value);", {
      ...packageFiles('outer', "export * from './middle.js';", {
        type: 'module',
        sideEffects: false,
      }),
      'node_modules/outer/middle.js': "export * from 'inner';",
      ...packageFiles('inner', "export const value = 'inner-value';", {
        type: 'module',
        sideEffects: false,
      }),
    });

    expect(result.code).toContain('inner-value');
    expect(result.packages).toEqual(['inner', 'outer']);
  });
});

// These run the script and its finished build with the installed Bun. A new Bun version that bundles
// in another way than it runs fails here first.
describe('the same verdict as bun file.ts', () => {
  const compiled = "Object.defineProperty(exports, '__esModule', { value: true });";

  /** What esbuild and tsup put at the top of a CommonJS file. */
  const prebundled = `
    var __create = Object.create; var __defProp = Object.defineProperty;
    var __copyProps = (to, from) => { for (const key of Object.getOwnPropertyNames(from)) if (!(key in to)) __defProp(to, key, { get: () => from[key], enumerable: true }); return to; };
    var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(Object.getPrototypeOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule ? __defProp(target, 'default', { value: mod, enumerable: true }) : target, mod));`;

  it.each([
    [
      'the entry that a package has for Bun',
      {
        ...packageFiles('graded', '', {
          type: 'module',
          exports: { development: './0.js', bun: './1.js', node: './2.js', default: './3.js' },
        }),
        ...Object.fromEntries(
          [0, 1, 2, 3].map((n) => [`node_modules/graded/${n}.js`, `export default ${n};`]),
        ),
      },
      '1',
    ],
    [
      'no entry that a package has for development',
      {
        ...packageFiles('graded', '', {
          type: 'module',
          exports: { development: './0.js', production: './1.js', default: './2.js' },
        }),
        ...Object.fromEntries(
          [0, 1, 2].map((n) => [`node_modules/graded/${n}.js`, `export default ${n};`]),
        ),
      },
      '2',
    ],
    [
      'the default export of a compiled CommonJS package',
      packageFiles('graded', `${compiled} exports.default = 1; exports.other = 2;`),
      '1',
    ],
    [
      'the default export of a compiled function',
      packageFiles(
        'graded',
        `module.exports = () => 0; ${compiled.replace('exports', 'module.exports')} module.exports.default = 1;`,
      ),
      '1',
    ],
    [
      'a whole compiled package that has no default export',
      packageFiles('graded', `${compiled} exports.other = 2;`),
      '{"other":2}',
    ],
    [
      'a whole CommonJS package',
      packageFiles('graded', 'module.exports = { default: 0 };'),
      '{"default":0}',
    ],
    [
      'a whole compiled file in a package of ES modules',
      {
        ...packageFiles('graded', '', { type: 'module', exports: './index.cjs' }),
        'node_modules/graded/index.cjs': `${compiled} exports.default = 1;`,
      },
      '{"default":1}',
    ],
    [
      'the default export of a compiled file that a nested package.json marks as CommonJS',
      {
        ...packageFiles('graded', '', { type: 'module', exports: './cjs/index.js' }),
        'node_modules/graded/cjs/package.json': '{ "type": "commonjs" }',
        'node_modules/graded/cjs/index.js': `${compiled} exports.default = 1;`,
      },
      '1',
    ],
    [
      'the default export of a compiled package in a project of ES modules',
      {
        'package.json': '{ "name": "bot", "type": "module" }',
        ...packageFiles('graded', `${compiled} exports.default = 1;`),
      },
      '1',
    ],
    [
      'the helper that another bundler put into a package',
      {
        ...packageFiles(
          'graded',
          `var __defProp = Object.defineProperty;
           var __toESM = (mod, isNodeMode, target) => (target = {}, isNodeMode || !mod || !mod.__esModule ? __defProp(target, 'default', { value: mod, enumerable: true }) : target);
           var library = { __esModule: true, default: 0, whole: 1 };
           export default __toESM(library, 1).default.whole;
           export const text = '__toESM(';`,
          { type: 'module' },
        ),
      },
      '1',
    ],
    [
      'the default export that a CommonJS package gets through import()',
      {
        ...packageFiles(
          'graded',
          "module.exports = { then: (done) => import('compiled').then((m) => done(m.default)) };",
        ),
        ...packageFiles('compiled', `${compiled} exports.default = 1;`),
      },
      '1',
    ],
    [
      'the default export that a package with its own helper gets through import()',
      {
        ...packageFiles(
          'graded',
          `${prebundled} __toESM(require('compiled'), 1);
           module.exports = { then: (done) => import('whole').then((m) => done(typeof m.default)) };`,
        ),
        ...packageFiles('compiled', `${compiled} exports.default = 1;`),
        ...packageFiles('whole', '', { type: 'module', exports: './index.cjs' }),
        'node_modules/whole/index.cjs': `${compiled} exports.default = 1;`,
      },
      '"object"',
    ],
    [
      'the default export of a compiled file whose name is not ASCII',
      {
        ...packageFiles('graded', '', { main: 'índice.js' }),
        'node_modules/graded/índice.js': `${compiled} exports.default = 1;`,
      },
      '1',
    ],
  ])('uses %s', async (_name, files, expected) => {
    const root = await createFolder({
      [SCRIPT]: "import value from 'graded'; console.log(JSON.stringify(await value));",
      ...files,
    });

    await writeFiles(root, { 'built.js': (await build(root)).code });

    const [local, built] = [SCRIPT, 'built.js'].map((path) =>
      execFileSync('bun', [path], { cwd: root, encoding: 'utf8' }).trim(),
    );

    expect(local).toBe(expected);
    expect(built).toBe(local);
  });

  it.each([
    ['declares itself', prebundled, ''],
    ['keeps in another file', "const chunk = require('./chunk.js');", 'chunk.'],
    ['takes out of another file', "const { __toESM } = require('./chunk.js');", ''],
    ['gets as a parameter', undefined, ''],
  ])('leaves the calls of a helper that a CommonJS package %s', async (_name, start, prefix) => {
    const calls = `[
      typeof ${prefix}__toESM(require('compiled'), 1).default, typeof ${prefix}__toESM(require('compiled')).default,
      typeof ${prefix}__toESM(require('whole'), 1).default, typeof ${prefix}__toESM(require('whole')).default]`;

    const { code } = await buildScript("import value from 'graded'; console.log(value);", {
      ...packageFiles(
        'graded',
        start === undefined
          ? `module.exports = ((__toESM) => ${calls})(require('./chunk.js').__toESM);`
          : `${start} module.exports = ${calls};`,
      ),
      'node_modules/graded/chunk.js': `${prebundled} exports.__toESM = __toESM;`,
      ...packageFiles('compiled', `${compiled} exports.default = 1;`),
      ...packageFiles('whole', '', { type: 'module', exports: './index.cjs' }),
      'node_modules/whole/index.cjs': `${compiled} exports.default = 1;`,
    });

    const root = await createFolder({ 'built.js': code });

    expect(
      execFileSync('bun', ['built.js'], { cwd: root, encoding: 'utf8' }).match(/object|number/gu),
    ).toEqual(['object', 'number', 'object', 'number']);
  });
});

describe('the same compiler options as bun file.ts', () => {
  const field =
    'class A { x = 1 } class B extends A { x; } export const x = String((new B() as any).x);';

  const settings = '{ "compilerOptions": { "useDefineForClassFields": false } }';

  it.each([
    ['uses the tsconfig.json of the project', 'bot/tsconfig.json', '1 1'],
    ['uses the jsconfig.json of the project', 'bot/jsconfig.json', '1 1'],
    ['ignores the one above the project', 'tsconfig.json', 'undefined undefined'],
    [
      'ignores one next to the metric',
      'bot/tasdiq/metrics/code/tsconfig.json',
      'undefined undefined',
    ],
  ])('%s', async (_name, path, expected) => {
    const parent = await createFolder({
      [`bot/${SCRIPT}`]: `${field} import { x as y } from './lib/b.ts'; console.log(x, y);`,
      'bot/tasdiq/metrics/code/lib/b.ts': field,
      [path]: settings,
    });

    const root = join(parent, 'bot');
    await writeFiles(root, { 'built.js': (await build(root)).code });

    for (const file of [SCRIPT, 'built.js'])
      expect(execFileSync('bun', [file], { cwd: root, encoding: 'utf8' })).toBe(`${expected}\n`);
  });

  it('does not lead an alias of a linked package to a file of the project', async () => {
    const paths = (target: string) =>
      `{ "compilerOptions": { "paths": { "@/*": ["${target}/*"] } } }`;

    const parent = await createFolder({
      [`bot/${SCRIPT}`]: "import { score } from 'shared'; console.log(score);",
      'bot/tsconfig.json': paths('./tasdiq/metrics/code'),
      'bot/tasdiq/metrics/code/utils.ts': 'export const score = 0;',
      'shared/package.json': '{ "name": "shared", "main": "src/index.ts" }',
      'shared/tsconfig.json': paths('./src'),
      'shared/src/index.ts': "export { score } from '@/utils.ts';",
      'shared/src/utils.ts': 'export const score = 1;',
    });

    const root = join(parent, 'bot');
    await mkdir(join(root, 'node_modules'));
    await symlink('../../shared', join(root, 'node_modules/shared'));
    await writeFiles(root, { 'built.js': (await build(root)).code });

    for (const file of [SCRIPT, 'built.js'])
      expect(execFileSync('bun', [file], { cwd: root, encoding: 'utf8' })).toBe('1\n');
  });

  it('does not take an enum from the project for a linked package', async () => {
    const paths = '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }';

    const parent = await createFolder({
      [`bot/${SCRIPT}`]: "import { Level } from 'shared'; console.log(Level.High);",
      'bot/tsconfig.json': paths,
      'bot/src/level.ts': 'export enum Level { High = 0 }',
      'shared/package.json': '{ "name": "shared", "main": "src/index.ts", "sideEffects": false }',
      'shared/tsconfig.json': paths,
      'shared/src/index.ts': "export { Level } from '@/level.ts';",
      'shared/src/level.ts': 'export enum Level { High = 1 }',
    });

    const root = join(parent, 'bot');
    await mkdir(join(root, 'node_modules'));
    await symlink('../../shared', join(root, 'node_modules/shared'));
    await writeFiles(root, { 'built.js': (await build(root)).code });

    for (const file of [SCRIPT, 'built.js'])
      expect(execFileSync('bun', [file], { cwd: root, encoding: 'utf8' })).toBe('1\n');
  });

  it('still finds what a linked package imports through its own alias', async () => {
    const parent = await createFolder({
      [`bot/${SCRIPT}`]: "import { value } from 'shared'; console.log(value);",
      'shared/package.json': '{ "name": "shared", "main": "src/index.ts" }',
      'shared/tsconfig.json': '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
      'shared/src/index.ts': "export { value } from '~/value.ts';",
      'shared/src/value.ts': "export const value = 'through-alias';",
    });

    await mkdir(join(parent, 'bot/node_modules'));
    await symlink('../../shared', join(parent, 'bot/node_modules/shared'));

    expect((await build(join(parent, 'bot'))).code).toContain('through-alias');
  });
});

describe('secrets', () => {
  const secret = 'never-upload-this';

  it('leaves environment values, .env files and Bun configuration out of the build', async () => {
    vi.stubEnv('METRIC_TOKEN', secret);
    vi.stubEnv('NODE_ENV', secret);
    vi.stubEnv('BUN_OPTIONS', `--define=FROM_OPTIONS:"${secret}" --env=inline`);

    const { code } = await buildScript(
      `import './empty.ts';
       console.log(process.env.METRIC_TOKEN, process.env.DOTENV_TOKEN, process.env.NODE_ENV);
       console.log(FROM_OPTIONS, FROM_BUNFIG);`,
      {
        'tasdiq/metrics/code/empty.ts': 'export {};',
        '.env': `DOTENV_TOKEN=${secret}`,
        '.env.local': `METRIC_TOKEN=${secret}`,
        'bunfig.toml': `[define]\nFROM_BUNFIG = '"${secret}"'\n`,
      },
    );

    expect(code).toContain('process.env.METRIC_TOKEN, process.env.DOTENV_TOKEN');
    expect(code).toContain('console.log(FROM_OPTIONS, FROM_BUNFIG)');
    expect(code).not.toContain(secret);
  });

  it('does not run macros', async () => {
    const macro = `export const read = () => '${secret}';`;

    await expect(
      buildScript(
        "import { read } from './macro.ts' with { type: 'macro' }; console.log(read());",
        {
          'tasdiq/metrics/code/macro.ts': macro,
        },
      ),
    ).rejects.toThrow('Bun reported an error');

    const { code } = await buildScript("import { read } from 'reader'; console.log(read());", {
      'package.json': JSON.stringify({ bun: { macros: { reader: { read: './macro.ts' } } } }),
      'macro.ts': macro,
      ...packageFiles('reader', "export const read = () => 'at run time';", { type: 'module' }),
    });

    expect(code).toContain('at run time');
    expect(code).not.toContain(secret);
  });

  it.each([
    ['.env', "'../../../.env' with { type: 'text' }", 'the hidden file .env'],
    ['a linked .env', "'./linked.txt'", 'the hidden file .env'],
    ['the .env of its own package', "'bot/.env' with { type: 'text' }", 'the hidden file .env'],
    ['a hidden package file', "'reader/.env' with { type: 'text' }", 'node_modules/reader/.env'],
    [
      'a hidden folder in a package',
      "'reader/.aws/credentials' with { type: 'text' }",
      'node_modules/reader/.aws/credentials',
    ],
    [
      'a tool cache next to the packages',
      "'../../../../node_modules/.cache/token.json'",
      'the hidden file',
    ],
    ['a project file elsewhere', "'../../../src/config.json'", 'src/config.json, which is outside'],
    ['a file outside the project', "'../../../../secret.json'", 'outside the project'],
    [
      "another project's package",
      "'../../../../other/node_modules/x/a.json'",
      'outside the project',
    ],
    [
      'a file type that push does not carry',
      "'./keys.toml'",
      'keys.toml, which cannot be uploaded',
    ],
  ])('refuses %s', async (_name, specifier, message) => {
    const parent = await createFolder({
      [`bot/${SCRIPT}`]: `import value from ${specifier}; console.log(value);`,
      'bot/package.json': JSON.stringify({ name: 'bot' }),
      'bot/.env': secret,
      'bot/src/config.json': `"${secret}"`,
      'bot/tasdiq/metrics/code/keys.toml': `key = "${secret}"`,
      'secret.json': `"${secret}"`,
      'other/node_modules/x/a.json': `"${secret}"`,
      ...packageFiles('reader', ''),
      'node_modules/reader/.env': secret,
      'node_modules/reader/.aws/credentials': secret,
      'node_modules/.cache/token.json': `"${secret}"`,
    });

    await symlink('../../../.env', join(parent, 'bot/tasdiq/metrics/code/linked.txt'));
    // Workspace installs link every member, and so the project itself.
    await symlink('../bot', join(parent, 'node_modules/bot'));

    const failure = await failureOf(build(join(parent, 'bot')));

    expect(failure.code).toBe('project_invalid');
    expect(failure.message).toContain(message);
  });

  it.each([
    ['.tasdiq/shared', '.tasdiq/shared/index.js as node_modules/measure/index.js'],
    ['../.private/shared', '../.private/shared/index.js as node_modules/measure/index.js'],
    ['.tasdiq/node_modules/measure', '.tasdiq/node_modules/measure/index.js as'],
    ['../.private/node_modules/measure', '../.private/node_modules/measure/index.js as'],
    ['node_modules/.private/measure', 'node_modules/.private/measure/index.js as'],
  ])('refuses a package that is linked from the hidden folder %s', async (folder, message) => {
    // The project is in a hidden folder too, as a worktree can be. That must not matter.
    const parent = await createFolder({
      [`.worktrees/bot/${SCRIPT}`]: "import value from 'measure'; console.log(value);",
    });

    const root = join(parent, '.worktrees/bot');

    await writeFiles(join(root, folder), {
      'package.json': JSON.stringify({ name: 'measure', main: 'index.js' }),
      'index.js': `module.exports = '${secret}';`,
    });
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(join('..', folder), join(root, 'node_modules/measure'));

    await expect(build(root)).rejects.toThrow(`It imports the hidden file ${message}`);
  });

  it.each([
    'shared',
    '../shared',
    'node_modules/.pnpm/measure@1/node_modules/measure',
    // Bun's shared store, for a project in the home folder and for one below it.
    '.bun/install/cache/links/measure@1.0.0-abc/node_modules/measure',
    '../.bun/install/cache/links/measure@1.0.0-abc/node_modules/measure',
  ])('allows a package linked from %s when the project is in a hidden folder', async (folder) => {
    const parent = await createFolder({
      [`.worktrees/bot/${SCRIPT}`]: "import value from 'measure'; console.log(value);",
    });

    const root = join(parent, '.worktrees/bot');
    const files = { 'package.json': '{ "name": "measure" }', 'index.js': 'module.exports = 1;' };
    await writeFiles(join(root, folder), files);
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(join(root, folder), join(root, 'node_modules/measure'));

    expect((await build(root)).packages).toEqual(['measure']);
  });

  it('refuses a workspace package that reaches outside its folder', async () => {
    const parent = await createFolder({
      [`bot/${SCRIPT}`]: "import { value } from 'shared'; console.log(value);",
      'shared/package.json': JSON.stringify({ name: 'shared', main: 'index.ts' }),
      'shared/index.ts': "import value from '../secret.json'; export { value };",
      'secret.json': `"${secret}"`,
    });

    await mkdir(join(parent, 'node_modules'));
    await symlink('../shared', join(parent, 'node_modules/shared'));

    await expect(build(join(parent, 'bot'))).rejects.toThrow('../secret.json, which is outside');
  });
});

describe('the same output everywhere', () => {
  const script = `
    import { file } from 'folder-aware';
    console.log(file, __dirname, __filename);
  `;

  const library = packageFiles(
    'folder-aware',
    "exports.file = require('helper')(__dirname, __filename);",
  );

  const helper = packageFiles('helper', "module.exports = (...paths) => paths.join(':');");

  it('does not depend on the folder or on how packages are installed', async () => {
    const flat = await createFolder({ [SCRIPT]: script, ...library, ...helper });
    const copy = join(await createFolder(), 'a/deeper/folder');
    await cp(flat, copy, { recursive: true });

    // Bun and pnpm keep packages in a store and link them, next to the packages they depend on.
    const linked = await createFolder({ [SCRIPT]: script, ...library, ...helper });
    const store = join(await createFolder(), 'links/folder-aware@1.0.0');
    await mkdir(store, { recursive: true });
    await rename(join(linked, 'node_modules'), join(store, 'node_modules'));
    await mkdir(join(linked, 'node_modules'));
    await symlink(
      join(store, 'node_modules/folder-aware'),
      join(linked, 'node_modules/folder-aware'),
    );

    const { code } = await build(flat);

    expect((await build(copy)).code).toBe(code);
    expect((await build(linked)).code).toBe(code);
    expect(code).toContain('// node_modules/helper/index.js');
    expect(code).not.toContain(flat);
  });

  it('finds a package whose entry is only another package that it installed for itself', async () => {
    const store = await createFolder({
      'outer/node_modules/outer/package.json': JSON.stringify({ name: 'outer', main: 'index.js' }),
      'outer/node_modules/outer/index.js': "module.exports = require('inner');",
      'inner/node_modules/inner/package.json': JSON.stringify({ name: 'inner', main: 'index.js' }),
      'inner/node_modules/inner/index.js': "module.exports = 'inner-value';",
    });

    const root = await createFolder({ [SCRIPT]: "import v from 'outer'; console.log(v);" });
    await mkdir(join(root, 'node_modules'));
    await symlink(join(store, 'outer/node_modules/outer'), join(root, 'node_modules/outer'));
    await symlink(join(store, 'inner/node_modules/inner'), join(store, 'outer/node_modules/inner'));

    const { code } = await build(root);

    expect(code).toContain('// node_modules/inner/index.js');
    expect(code).not.toContain(store);
  });

  it('leaves text alone that looks like a comment of Bun', async () => {
    const text = (path: string) => ['', `/* ${path} */`, `// ${path}`, ''].join('\n');

    const root = await createFolder({
      [SCRIPT]: `import { a } from './a.ts'; import b from 'outer'; import text from './text.txt';
        const own = \`${text('tasdiq/metrics/code/a.ts')}${text('node_modules/outer/index.js')}\`;
        console.log(a, b, own, text);`,
      'tasdiq/metrics/code/a.ts': 'export const a = 1;',
      'tasdiq/metrics/code/text.txt': text('tasdiq/metrics/code/a.ts'),
      ...packageFiles('outer', 'module.exports = 2;'),
    });

    await writeFiles(root, { 'built.js': (await build(root)).code });

    const [local, built] = [SCRIPT, 'built.js'].map((path) =>
      execFileSync('bun', [path], { cwd: root, encoding: 'utf8' }),
    );

    expect(built).toBe(local);
  });

  it('gives the same output when a folder on the way has a name that is not ASCII', async () => {
    const files = {
      'store/outer@1.0.0/node_modules/outer/package.json': '{ "main": "index.js" }',
      'store/outer@1.0.0/node_modules/outer/index.js': "module.exports = require('path').sep;",
      [`bot/${SCRIPT}`]: "import value from 'outer'; console.log(value);",
    };

    const codes = await Promise.all(
      ['josé', 'jose'].map(async (user) => {
        const home = join(await createFolder(), user);
        await writeFiles(home, files);
        await mkdir(join(home, 'bot/node_modules'));
        await symlink(
          join(home, 'store/outer@1.0.0/node_modules/outer'),
          join(home, 'bot/node_modules/outer'),
        );

        return (await build(join(home, 'bot'))).code;
      }),
    );

    expect(codes[0]).toBe(codes[1]);
    expect(codes[0]).toContain('// node_modules/outer/index.js');
  });

  it('fails when code names a folder of this machine, and says whose code it is', async () => {
    const root = await createFolder({ [SCRIPT]: "import v from 'pathy'; console.log(v);" });
    const store = await createFolder();
    const pathy = join(store, 'node_modules/pathy');

    await writeFiles(store, packageFiles('pathy', `module.exports = '${pathy}/data.json';`));
    await mkdir(join(root, 'node_modules'));
    await symlink(pathy, join(root, 'node_modules/pathy'));

    await expect(build(root)).rejects.toThrow(
      `Package pathy puts the path ${pathy} into the build`,
    );

    await writeFiles(root, { [SCRIPT]: `import './a.ts'; console.log('${root}/a.json');` });
    await writeFiles(root, { 'tasdiq/metrics/code/a.ts': 'export {};' });
    await expect(build(root)).rejects.toThrow(`score.ts puts the path ${root} into the build`);
  });
});

describe('metrics that cannot run in the cloud', () => {
  it.each([
    ['a CommonJS require', "module.exports = require('tty').isatty(1);", {}, 'imports tty'],
    [
      'an import',
      "import { get } from 'node:http'; export default get;",
      { type: 'module' },
      'imports node:http',
    ],
    [
      'a require that the package creates',
      "import { createRequire } from 'node:module'; const load = createRequire(import.meta.url); export default load('node:vm');",
      { type: 'module' },
      'imports node:vm',
    ],
    [
      'a dynamic import of bun',
      "export default await import('bun');",
      { type: 'module' },
      'uses import() for bun',
    ],
    [
      'a file that it loads at run time',
      "import { createRequire } from 'node:module'; export default createRequire(import.meta.url)('./package.json');",
      { type: 'module' },
      'loads ./package.json at run time',
    ],
    [
      'require.resolve',
      "module.exports = require.resolve('./package.json');",
      {},
      'uses require.resolve()',
    ],
    [
      'a dynamic import',
      "export default await import('node:os');",
      { type: 'module' },
      'uses import() for node:os',
    ],
  ])('names the package behind %s', async (_name, source, manifest, message) => {
    await expect(
      buildScript(
        "import value from 'unsupported'; console.log(value);",
        packageFiles('unsupported', source, manifest),
      ),
    ).rejects.toThrow(`Package unsupported ${message}`);
  });

  it.each([
    "import { createRequire } from 'node:module'; export default createRequire(import.meta.url)('node:vm');",
    "import { createRequire as make } from 'module'; const load = make(import.meta.url); export default load('node:vm');",
    'import * as module from "node:module"; export default module.createRequire(import.meta.url)(`node:vm`);',
    "const load = require; export default load('node:vm');",
    "export default import.meta.require('node:vm');",
  ])('names the package that hides a built-in with %s', async (source) => {
    await expect(
      buildScript(
        "import value from 'hiding'; console.log(value);",
        packageFiles('hiding', source, { type: 'module' }),
      ),
    ).rejects.toThrow('Package hiding imports node:vm');
  });

  it.each([
    ["import { hash } from 'bun'; export default hash;", 'Bun.hash'],
    ["import * as bun from 'bun'; export default bun.hash('a');", 'Bun.hash'],
    ["import bun from 'bun'; export default bun.hash('a');", 'Bun.hash'],
    ['const { version, hash: digest } = Bun; export default digest(version);', 'Bun.hash'],
    ["const bun = Bun; export default bun.hash('a');", 'Bun.hash'],
    ["export default Bun['hash']('a');", 'Bun.hash'],
    ["export default ['a'].map(Bun.hash);", 'Bun.hash'],
    ["export default Bun.password.hash('a');", 'Bun.password'],
    ['export default new Bun.CryptoHasher(`md5`);', 'Bun.CryptoHasher'],
  ])('names the package that needs a missing part of Bun in %s', async (source, member) => {
    await expect(
      buildScript("import value from 'bunny'; console.log(value);", {
        ...packageFiles('bunny', '', { type: 'module', exports: { bun: './bun.js' } }),
        'node_modules/bunny/bun.js': source,
      }),
    ).rejects.toThrow(`Package bunny uses ${member}, which the cloud runtime does not have`);
  });

  it('reads no text as code, and allows a part of Bun that the code looks for first', async () => {
    const { code } = await buildScript("import value from 'careful'; console.log(value);", {
      ...packageFiles(
        'careful',
        `const help = "require('node:net')"; const usage = \`Bun.hash(1), require("node:vm")\`;
         // import 'node:http'; Bun.serve({})
         const local = { Bun: { hash: 1 } }; const digest = Bun.hash ? Bun.hash('a') : local.Bun.hash;
         const width = typeof Bun.stringWidth === 'function' ? Bun.stringWidth('a') : 1;
         export default [digest, help, usage, width, /require('tty')/.source, Bun.version.length > 0];`,
        { type: 'module' },
      ),
    });

    expect(code).toContain("require('node:net')");
  });

  it('names a UMD package that loads its own files through a parameter', async () => {
    const umd = (body: string) =>
      `(function (factory) { if (typeof module === 'object') module.exports = factory(require); })(function (require) { ${body} });`;

    await expect(
      buildScript("import value from 'umd'; console.log(value);", {
        ...packageFiles('umd', umd("return require('./part');")),
        'node_modules/umd/part.js': 'module.exports = 1;',
      }),
    ).rejects.toThrow('Package umd loads ./part at run time');

    // A package that another tool bundled has its own `require`, which works.
    const { code } = await buildScript("import value from 'browserified'; console.log(value);", {
      ...packageFiles(
        'browserified',
        "module.exports = (function (files) { return (function run(name) { const file = { exports: {} }; files[name](run, file); return file.exports; })('./a'); })({ stream: function (require, module) {}, './a': function (require, module) { require('stream'); module.exports = require('./b'); }, './b': function (require, module) { module.exports = 1; } });",
      ),
    });

    expect(code).toContain('("./b")');
  });

  it.each([
    "load('weights')",
    "load('not-installed')",
    "load('./weights.json')",
    "load('bun:sqlite')",
    'load(`./${language}.json`)',
    "{ ...load('weights') }",
  ])(
    'refuses %s in a package, which would silently take its fallback in the cloud',
    async (call) => {
      await expect(
        buildScript("import { score } from 'loader'; console.log(score);", {
          ...packageFiles(
            'loader',
            `import { createRequire } from 'node:module'; const load = createRequire(import.meta.url);
           const language = process.argv[2]; let data; try { data = ${call}; } catch {}
           export const score = data?.word ?? 0;`,
            { type: 'module' },
          ),
        }),
      ).rejects.toThrow('Package loader loads ');
    },
  );

  it.each([
    [
      'createRequire()',
      "import { createRequire } from 'node:module'; export const load = createRequire(import.meta.url);",
    ],
    [
      'createRequire()',
      "import * as m from 'module'; export const load = [m.createRequire('/')][0];",
    ],
    ['import.meta.require()', 'export const load = (name) => import.meta.require(name);'],
    ['require as a value', 'export const load = require;'],
  ])('refuses %s in TypeScript of the user, whatever it loads', async (way, source) => {
    const parent = await createFolder({
      [`linked/${SCRIPT}`]: "import { load } from 'loader'; console.log(load);",
      'loader/package.json': '{ "type": "module", "main": "index.ts" }',
      'loader/index.ts': source,
      [`own/${SCRIPT}`]: "import { load } from './loader.ts'; console.log(load);",
      'own/tasdiq/metrics/code/loader.ts': source,
    });

    await mkdir(join(parent, 'linked/node_modules'));
    await symlink('../../loader', join(parent, 'linked/node_modules/loader'));

    await expect(build(join(parent, 'linked'))).rejects.toThrow(`Package loader uses ${way}`);
    await expect(build(join(parent, 'own'))).rejects.toThrow(`code/loader.ts uses ${way}`);
  });

  it('allows the name require for other things than loading', async () => {
    const { code } = await buildScript(
      `import settings from './settings.json';
       const rule = { require: ['refund'] }; const { require: must } = rule;
       class Rule { require = 2; }
       const check = (require: string[]) => require.length;
       console.log(settings.require, rule.require, must, new Rule().require, check(['a']));`,
      { 'tasdiq/metrics/code/settings.json': '{ "require": ["x"] }' },
    );

    expect(code).toContain('refund');
  });

  it('allows what esbuild, tsdown and browserify write into JavaScript of the user', async () => {
    const tools = {
      'esbuild.js': `var __require = /* @__PURE__ */ ((x) => typeof require !== 'undefined' ? require : typeof Proxy !== 'undefined' ? new Proxy(x, { get: (a, b) => (typeof require !== 'undefined' ? require : a)[b] }) : x)(function (x) { throw Error(x); });
        export const a = __require('path').sep;`,
      'tsdown.js': `import { createRequire } from 'node:module';
        var __require = /* @__PURE__ */ createRequire(import.meta.url);
        export const b = __require('path').sep;`,
      'browserify.js':
        "export const c = (function (files) { return (function run(name) { const file = { exports: {} }; files[name](run, file); return file.exports; })('./a'); })({ './a': function (require, module) { module.exports = require('./b'); }, './b': function (require, module) { module.exports = 1; } });",
    };

    const use = (from: string) =>
      `import { a } from '${from}/esbuild.js'; import { b } from '${from}/tsdown.js'; import { c } from '${from}/browserify.js'; console.log(a, b, c);`;

    const parent = await createFolder({
      [`own/${SCRIPT}`]: use('.'),
      [`linked/${SCRIPT}`]: use('tools'),
      'tools/package.json': '{ "name": "tools", "type": "module" }',
      ...Object.fromEntries(
        Object.entries(tools).flatMap(([name, source]) => [
          [`own/tasdiq/metrics/code/${name}`, source],
          [`tools/${name}`, source],
        ]),
      ),
    });

    await mkdir(join(parent, 'linked/node_modules'));
    await symlink('../../tools', join(parent, 'linked/node_modules/tools'));

    for (const project of ['own', 'linked']) {
      const root = join(parent, project);
      await writeFiles(root, { 'built.js': (await build(root)).code });

      for (const file of [SCRIPT, 'built.js'])
        expect(execFileSync('bun', [file], { cwd: root, encoding: 'utf8' })).toBe('/ / 1\n');
    }
  });

  it.each([
    "globalThis.require = load; data = globalThis.require('node:zlib');",
    "const tools = { require: load }; data = tools.require('node:zlib');",
    "data = ((_require) => _require('node:zlib'))(load);",
    `data = new Function('require', "return require('node:zlib')")(load);`,
  ])('refuses a built-in that JavaScript of the user gets with %s', async (statement) => {
    await expect(
      buildScript("import { score } from './load.js'; console.log(score);", {
        'tasdiq/metrics/code/load.js': `import { createRequire } from 'node:module';
          const load = createRequire(import.meta.url); let data;
          try { ${statement} } catch {} export const score = data ? 1 : 0;`,
      }),
    ).rejects.toThrow('code/load.js imports node:zlib');
  });

  it('allows a short name that a minifier uses for a loader and for other things', async () => {
    const { code } = await buildScript("import { a, b } from './min.js'; console.log(a, b);", {
      'tasdiq/metrics/code/min.js':
        "import{createRequire as t}from'node:module';var e=t(import.meta.url);const n=e('path').sep;const r=(e)=>e(1);export const a=n,b=r((e)=>e+1);",
    });

    expect(code).toContain('path');
  });

  it('refuses a name that JavaScript of the user computes', async () => {
    await expect(
      buildScript("import { score } from './load.js'; console.log(score);", {
        'tasdiq/metrics/code/load.js': `import { createRequire } from 'node:module';
          const load = createRequire(import.meta.url); const language = process.argv[2];
          export let score = 0; try { score = load('./' + language + '.json').word; } catch {}`,
      }),
    ).rejects.toThrow('code/load.js loads a name that it computes at run time');
  });

  it('names the package in which esbuild wrapped a missing built-in', async () => {
    await expect(
      buildScript("import value from 'wrapped'; console.log(value);", {
        ...packageFiles(
          'wrapped',
          `var __require = /* @__PURE__ */ ((x) => typeof require !== 'undefined' ? require : x)(function (x) { throw Error(x); });
           var value = 0; try { value = __require('zlib').constants ? 1 : 0; } catch {} export default value;`,
          { type: 'module' },
        ),
      }),
    ).rejects.toThrow('Package wrapped imports zlib');
  });

  it('names the right package when several load modules themselves', async () => {
    const loading = (name: string) =>
      `import { createRequire } from 'node:module'; const load = createRequire(import.meta.url); export const value = load('${name}');`;

    await expect(
      buildScript(
        "import { value as a } from 'aaa'; import { value as b } from 'bbb'; console.log(a, b);",
        {
          ...packageFiles('aaa', loading('fs'), { type: 'module' }),
          ...packageFiles('bbb', loading('vm'), { type: 'module' }),
        },
      ),
    ).rejects.toThrow('Package bbb imports vm');
  });

  it('allows built-ins that the cloud has, unused imports and missing optional packages', async () => {
    const { code } = await buildScript("import { size } from 'supported'; console.log(size);", {
      ...packageFiles('supported', "export { size } from './size.cjs'; export * from './web.js';", {
        type: 'module',
      }),
      'node_modules/supported/size.cjs':
        "const { inspect } = require('util'); try { require('not-installed'); } catch {} import('not-installed').catch(() => {}); const load = require; exports.locale = (name) => load('./locale/' + name); exports.size = inspect(1);",
      'node_modules/supported/web.js':
        "import { get } from 'node:http'; export const load = () => get('http://localhost');",
    });

    expect(code).toContain('__require("util")');
    expect(code).not.toContain('node:http');
  });

  it.each([
    [
      'a compiled file',
      "module.exports = require('./build/addon.node');",
      'needs the native addon',
    ],
    ['a loader package', "module.exports = require('bindings')('addon');", 'loads a native addon'],
  ])('names the package that has a native addon behind %s', async (_name, source, message) => {
    await expect(
      buildScript("import addon from 'native'; console.log(addon);", {
        ...packageFiles('native', source),
        ...packageFiles('bindings', 'module.exports = (name) => name;'),
        'node_modules/native/build/addon.node': 'binary',
      }),
    ).rejects.toThrow(`Package native ${message}`);
  });

  it('names the package whose import cannot be followed or found', async () => {
    const unknown = await failureOf(
      buildScript(
        "import 'plugins';",
        packageFiles('plugins', 'module.exports = require(process.argv[2]);'),
      ),
    );

    expect(unknown.message).toContain('in package plugins');
    expect(JSON.stringify(unknown.details)).toContain('node_modules/plugins/index.js:1');

    const missing = await failureOf(buildScript("import 'not-installed';"));
    expect(JSON.stringify(missing.details)).toContain('not-installed');
  });

  it('says which package makes a build too large', async () => {
    await expect(
      buildScript("import table from 'tables'; console.log(table);", {
        ...packageFiles('tables', `module.exports = '${'x'.repeat(1_200_000)}';`),
      }),
    ).rejects.toThrow(
      /score\.ts cannot be pushed\. The build is 1\.15 MiB, most of it from tables/u,
    );
  });

  it.each([
    [
      '#lib/a.ts',
      { 'package.json': { name: 'bot', imports: { '#lib/*': './tasdiq/metrics/code/lib/*' } } },
    ],
    [
      '@lib/a.ts',
      {
        'tsconfig.json': {
          compilerOptions: { paths: { '@lib/*': ['./tasdiq/metrics/code/lib/*'] } },
        },
      },
    ],
  ])('refuses the alias %s, which pull could not restore', async (alias, settings) => {
    await expect(
      buildScript(`import { a } from '${alias}'; console.log(a);`, {
        'tasdiq/metrics/code/lib/a.ts': 'export const a = 1;',
        ...Object.fromEntries(
          Object.entries(settings).map(([path, value]) => [path, JSON.stringify(value)]),
        ),
      }),
    ).rejects.toThrow(`imports tasdiq/metrics/code/lib/a.ts as ${alias}`);
  });

  it.each([
    ['#nice', { 'package.json': { name: 'bot', imports: { '#nice': 'real' } } }],
    [
      'nice',
      {
        'tsconfig.json': { compilerOptions: { paths: { nice: ['./node_modules/real/index.js'] } } },
      },
    ],
  ])(
    'refuses the alias %s for a package, which pull could not restore',
    async (alias, settings) => {
      await expect(
        buildScript(`import value from '${alias}'; console.log(value);`, {
          ...packageFiles('real', 'module.exports = 1;'),
          ...Object.fromEntries(
            Object.entries(settings).map(([path, value]) => [path, JSON.stringify(value)]),
          ),
        }),
      ).rejects.toThrow(`score.ts imports the alias ${alias}.`);
    },
  );

  it('names a package that adds only the value of an enum', async () => {
    const { code, packages } = await buildScript(
      "import { Level } from 'levels'; console.log(Level.High);",
      {
        ...packageFiles('levels', '', { type: 'module', main: 'index.ts' }),
        'node_modules/levels/index.ts': "export enum Level { High = 'enum-text' }",
      },
    );

    expect(code).toContain('enum-text');
    expect(packages).toEqual(['levels']);
  });

  it('refuses a second import of a file that only a link or an alias leads to', async () => {
    const files = {
      'package.json': JSON.stringify({
        name: 'bot',
        imports: { '#a': './tasdiq/metrics/code/a.ts' },
      }),
      'tasdiq/metrics/code/a.ts': 'export const a = 1;',
    };

    await expect(
      buildScript(
        "import { a } from './a.ts'; import { a as b } from '#a'; console.log(a, b);",
        files,
      ),
    ).rejects.toThrow('score.ts imports tasdiq/metrics/code/a.ts as #a');

    const root = await createFolder({
      ...files,
      [SCRIPT]:
        "import { a } from './a.ts'; import { a as b } from './link.ts'; console.log(a, b);",
    });

    await symlink('a.ts', join(root, 'tasdiq/metrics/code/link.ts'));
    await expect(build(root)).rejects.toThrow('imports tasdiq/metrics/code/a.ts as ./link.ts');
  });

  it('finds a file by every relative name that works after a pull', async () => {
    const result = await buildScript(
      ['./a.ts', './a', './a.js', './lib', './lib/', './lib/index', './lib/../a.ts', './d.json']
        .map((path, index) => `import v${index} from '${path}'; console.log(v${index});`)
        .join('\n'),
      {
        'tasdiq/metrics/code/a.ts': 'export default 1;',
        'tasdiq/metrics/code/lib/index.ts': "export { default } from '..';",
        'tasdiq/metrics/code/index.ts': 'export default 2;',
        'tasdiq/metrics/code/d.json': '{}',
      },
    );

    expect(result.projectFiles).toHaveLength(5);
  });

  it('refuses a project file that Bun would leave out of the upload', async () => {
    await expect(
      buildScript("import { a } from './lib/index.ts'; console.log(a);", {
        'package.json': JSON.stringify({ name: 'bot', sideEffects: false }),
        'tasdiq/metrics/code/lib/index.ts': "export * from './a.ts';",
        'tasdiq/metrics/code/lib/a.ts': 'export const a = 1;',
      }),
    ).rejects.toThrow('Bun skips tasdiq/metrics/code/lib/index.ts');
  });
});

describe('the Bun that builds', () => {
  it('stops and says what to do when a newer Bun picks default imports in another way', async () => {
    const bun = execFileSync('bun', ['--print', 'process.execPath'], { encoding: 'utf8' }).trim();

    // Stands in for a later version: it runs the real Bun and then changes the helper in the output.
    const folder = await createFolder({
      bun: `#!/bin/sh
case "$*" in *--print*) echo "1.9.7 $0"; exit;; esac
'${bun}' "$@" || exit
for argument; do case "$argument" in --outdir=*) output="\${argument#--outdir=}/metric.js";; esac; done
/usr/bin/sed 's/isNodeMode/nodeMode/g' "$output" > "$output.new" && /bin/mv "$output.new" "$output"
`,
    });

    await chmod(join(folder, 'bun'), 0o755);
    vi.stubEnv('PATH', folder);

    const failure = await failureOf(
      buildScript("import value from 'plain'; console.log(value);", {
        ...packageFiles('plain', 'module.exports = 1;'),
      }),
    );

    expect(failure.code).toBe('metric_infrastructure_failed');
    expect(failure.message).toContain('Bun 1.9.7 bundles CommonJS packages in a way');
    expect(failure.hint).toContain('npm install -g @tasdiq/cli@latest');
    expect(failure.hint).toContain('npm install -g bun@1.4.5');
  });

  it.each([
    ['is missing', undefined, 'Bun could not be started'],
    ['is too old', "#!/bin/sh\necho '1.3.9 /usr/bin/bun'\n", 'Bun 1.3.9 is too old'],
  ])('explains what to do when it %s', async (_name, executable, message) => {
    const root = await createFolder({ [SCRIPT]: "import './a.ts';" });
    const folder = await createFolder(executable === undefined ? {} : { bun: executable });

    if (executable !== undefined) await chmod(join(folder, 'bun'), 0o755);
    vi.stubEnv('PATH', folder);

    const failure = await failureOf(build(root));

    expect(failure.code).toBe('metric_infrastructure_failed');
    expect(failure.message).toContain(message);
    expect(failure.hint).toContain('https://bun.com');
  });
});
