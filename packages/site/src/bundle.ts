import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** Inline the scene and its model so the built page also runs from a file URL. */
const bundlePage = async (): Promise<string> => {
  const [template, license, bundle] = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../LICENSE', import.meta.resolve('three')), 'utf8'),
    build({
      entryPoints: [fileURLToPath(new URL('scene/main.js', import.meta.url))],
      loader: { '.glb': 'binary' },
      bundle: true,
      minify: true,
      write: false,
    }),
  ]);

  // A replacer keeps dollar signs in the generated JavaScript literal.
  return template.replace(
    '<!--SCRIPT-->',
    () => `<!-- ${license} -->\n<script>${bundle.outputFiles[0]!.text}</script>`,
  );
};

export { bundlePage };
