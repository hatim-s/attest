import { bundlePage } from './bundle.js';
import { mkdir, writeFile } from 'node:fs/promises';

const output = new URL('../dist/', import.meta.url);

await mkdir(output, { recursive: true });

await writeFile(new URL('index.html', output), await bundlePage());
