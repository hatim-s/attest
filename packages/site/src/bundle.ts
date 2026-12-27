import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** Inline the scene and its model so the built page also runs from a file URL. */
const bundlePage = async (): Promise<string> => {
  const [template, license, fontLicense, bundle] = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../LICENSE', import.meta.resolve('three')), 'utf8'),
    readFile(new URL('../../web/src/appearance/FONT-LICENSE.txt', import.meta.url), 'utf8'),
    build({
      entryPoints: [fileURLToPath(new URL('scene/main.js', import.meta.url))],
      outfile: 'scene.js',
      loader: { '.glb': 'binary', '.woff2': 'dataurl' },
      bundle: true,
      minify: true,
      write: false,
    }),
  ]);

  const script = bundle.outputFiles.find((file) => file.path.endsWith('.js'));
  const styles = bundle.outputFiles.find((file) => file.path.endsWith('.css'));

  if (!script || !styles) throw new Error('Missing scene script or appearance styles.');

  // Replacers keep dollar signs in the generated code literal.
  return template
    .replace('<!--APPEARANCE-->', () => `<style>${styles.text}</style>`)
    .replace(
      '<!--SCRIPT-->',
      () => `<!-- ${license}\n${fontLicense} -->\n<script>${script.text}</script>`,
    );
};

export { bundlePage };
