import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll } from 'vitest';

const tasdiqHome = await mkdtemp(join(tmpdir(), 'tasdiq-home-'));

process.env.TASDIQ_HOME = tasdiqHome;

afterAll(() => rm(tasdiqHome, { force: true, recursive: true }));
