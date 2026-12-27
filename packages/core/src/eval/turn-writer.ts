import type { TestCase, TestResource } from '@tasdiq/contracts';

/** Reports a missing writer for a generated turn without requiring one for authored stories. */
const missingTurnWriter = (test: TestResource, testCase: TestCase) => {
  if (test.turn_writer || !testCase.story?.turns.some((turn) => 'generate' in turn)) return;

  return {
    message: `Test ${test.id} needs a turn writer for case ${testCase.id}.`,
    details: { test_id: test.id, case_id: testCase.id },
    hint: `Run \`tasdiq test edit ${test.id} --turn-writer-model <provider/model>\` or pass \`--turn-writer-agent <agent-id>\`.`,
  };
};

export { missingTurnWriter };
