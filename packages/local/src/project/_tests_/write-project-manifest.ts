import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { PROJECT_SCHEMA_ID } from '@tasdiq/contracts';

/** Makes a directory an Tasdiq project without any resources. */
const writeProjectManifest = (directory: string): Promise<void> =>
  writeFile(
    join(directory, 'tasdiq.project.json'),
    JSON.stringify({
      schema: PROJECT_SCHEMA_ID,
      project_id: '01ARZ3NDEKTSV4RRFFQ69G5FAB',
      name: 'Fixture',
      resources: { agents: [], tests: [], datasets: [], metrics: [] },
    }),
  );

export { writeProjectManifest };
