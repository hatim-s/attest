import * as Effect from 'effect/Effect';
import { EvalApplication } from './eval-application.js';
import { openEvalProjectStore } from './eval-project-path.js';

/** Serializes path capture and shares one runs/cache handle per project in this application. */
const applicationStore = Effect.fn('applicationStore')(function* (projectRoot: string) {
  const app = yield* EvalApplication;

  return yield* app.opens.withPermit(
    Effect.gen(function* () {
      const existing = app.stores.get(projectRoot);

      if (existing !== undefined) return existing;
      const store = yield* openEvalProjectStore(projectRoot, app.owner);
      app.stores.set(projectRoot, store);

      return store;
    }),
  );
});

export { applicationStore };
