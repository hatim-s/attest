/**
 * A Pi extension that posts the tasdiq completion from inside Pi once the run settles. Use it
 * when something other than `@tasdiq/client` starts Pi for an tasdiq callback trigger: pass the
 * trigger's callback and ids through the environment and load the extension explicitly.
 *
 *   TASDIQ_CALLBACK_URL=... TASDIQ_CALLBACK_TOKEN=... TASDIQ_RUN_ID=... TASDIQ_CASE_ID=... \
 *     pi --no-session -e ./pi-extension-tasdiq-hook.ts -p "the case prompt"
 *
 * It reports the last assistant message's text, or its error. Artifacts and traces are left to
 * the `@tasdiq/client` runner, which sees the whole RPC stream and the workspace.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function tasdiqCompletionHook(pi: ExtensionAPI): void {
  const url = process.env.TASDIQ_CALLBACK_URL;
  const token = process.env.TASDIQ_CALLBACK_TOKEN;

  // Pi's shell inherits this environment; the agent under test must not post its own completion.
  delete process.env.TASDIQ_CALLBACK_TOKEN;
  const runId = process.env.TASDIQ_RUN_ID;
  const caseId = process.env.TASDIQ_CASE_ID;

  if (!url || !token || !runId || !caseId) {
    console.error(
      '[tasdiq-hook] TASDIQ_CALLBACK_URL, _TOKEN, TASDIQ_RUN_ID and TASDIQ_CASE_ID are required.',
    );

    return;
  }

  let text = '';
  let failure: string | undefined;
  let posted = false;

  pi.on('message_end', (event) => {
    const message = event.message;

    if (message.role !== 'assistant') return;
    text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
    failure =
      message.stopReason === 'error' || message.stopReason === 'aborted'
        ? (message.errorMessage ?? `stopReason ${message.stopReason}`)
        : undefined;
  });

  // agent_settled, not agent_end: retries and queued follow-ups can still run after agent_end.
  pi.on('agent_settled', async (event) => {
    if (posted) return;
    posted = true;

    const outcome =
      event.aborted || failure !== undefined
        ? { error: { code: 'pi_agent_failed', message: failure ?? 'Pi aborted the run.' } }
        : { output: text };

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol: 'tasdiq.agent-completion',
          run_id: runId,
          case_id: caseId,
          ...outcome,
        }),
        // Never hold up Pi's shutdown on an unreachable receiver.
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) console.error(`[tasdiq-hook] receiver answered ${response.status}`);
    } catch (error) {
      console.error('[tasdiq-hook] completion not delivered:', error);
    }
  });
}
