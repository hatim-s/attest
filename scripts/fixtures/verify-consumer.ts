import { Effect } from 'effect';
import { createApiClient } from '@tasdiq/api/client';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cliResultSchema, parseWithSchema } from '@tasdiq/contracts';
import { openStore, withStoreScope } from '@tasdiq/local/store';
import { startViewServer } from '@tasdiq/local/view-server';
import { invokeAgent, justBashIsolation } from '@tasdiq/executor';
import { createAgentRunner } from '@tasdiq/client';
import { collectArtifacts, serveCallbackRunner } from '@tasdiq/client/node';
import { createPiHandler } from '@tasdiq/client/pi';
import { executeResolvedEvalPlan } from '@tasdiq/runtime';
import { createSingleProjectCatalog, selectCases } from '@tasdiq/core';
import { dashboardHtml } from '@tasdiq/web/embedded';
import { runCli } from '@tasdiq/cli';

assert(runCli instanceof Function);

assert(createApiClient instanceof Function);

assert(invokeAgent instanceof Function);

// Acquiring the optional adapter in this install must fail with an actionable message.
await assert.rejects(
  Effect.runPromise(
    justBashIsolation()({
      runId: 'release-check',
      testId: 'smoke',
      caseId: 'case',
      configuredIndex: 0,
      workerIndex: 0,
      signal: new AbortController().signal,
    }),
  ),
  /Run npm install just-bash to use justBashIsolation/,
);

assert(collectArtifacts instanceof Function);

assert(createPiHandler() instanceof Function);

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const runner = yield* createAgentRunner({
        handler: () => Effect.succeed({ output: null }),
        triggerToken: 'release-check',
      });

      const served = yield* serveCallbackRunner(runner, { port: 0 });
      yield* Effect.promise(async () => {
        const trigger = await fetch(served.url, {
          method: 'POST',
          headers: { authorization: 'Bearer release-check', 'content-type': 'application/json' },
          body: '{}',
        });

        assert.equal(trigger.status, 400);
      });
      yield* runner.close();
    }),
  ),
);

assert(executeResolvedEvalPlan instanceof Function);

assert(selectCases instanceof Function);

assert.equal(parseWithSchema(cliResultSchema, {}).ok, false);

assert.ok(dashboardHtml.includes('<html'));

const schema: unknown = JSON.parse(
  await readFile(new URL(import.meta.resolve('@tasdiq/schemas/generated/project.json')), 'utf8'),
);

assert.ok(schema && Object.hasOwn(schema, '$schema'));

await Effect.runPromise(
  withStoreScope((owner) =>
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* openStore('release-check.db', owner);
        assert.deepEqual(yield* store.runs.listRuns(), { items: [] });

        const server = yield* startViewServer({
          catalog: createSingleProjectCatalog({ key: 'release', name: 'Release' }, store.runs),
          close: () => Effect.void,
          indexHtml: dashboardHtml,
          port: 0,
        });

        try {
          const response = yield* Effect.promise(() => fetch(server.url));
          assert.equal(response.status, 200);
          assert.ok(
            (yield* Effect.promise(() => response.text())).includes('window.__TASDIQ_BOOTSTRAP__='),
          );

          const runs = yield* Effect.promise(() =>
            fetch(new URL('/api/projects/release/runs', server.url)),
          );

          assert.deepEqual(yield* Effect.promise(() => runs.json()), { items: [] });
        } finally {
          yield* server.close();
        }
      }),
    ),
  ),
);
