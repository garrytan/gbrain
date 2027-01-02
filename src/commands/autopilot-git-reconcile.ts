/**
 * Autopilot's reconcile: each daemon tick runs `gbrain sources git-reconcile` over the sources whose sync is on, in this
 * process, so it works on every engine (a PGLite daemon holds the data directory, and a child could not open it). It
 * never blocks the daemon's event loop, its lease renewals or its heartbeat: Git reads and fetches are bounded async
 * children, and every pull and publish (synchronous Git work) runs in a bounded `gbrain git commit-push` child, a managed
 * checkout's through `gbrain sources refresh`. A failure is logged and the tick goes on; the next tick retries.
 */
import type { BrainEngine } from '../core/engine.ts';
import { askText, mergedText } from '../core/git/behind.ts';
import { reconcileLine, reconcileSources } from './sources-git-reconcile.ts';

export interface AutopilotReconcileOutcome { ok: boolean; lines: string[] }

export async function autopilotReconcile(engine: BrainEngine, opts: { childTimeoutMs?: number } = {}): Promise<AutopilotReconcileOutcome> {
  try {
    const results = await reconcileSources(engine, { waitMs: 0, unattended: true, ...(opts.childTimeoutMs ? { childTimeoutMs: opts.childTimeoutMs } : {}) });
    const lines = results.filter(r => r.status !== 'in_sync' && r.status !== 'no_repo' && r.status !== 'no_upstream')
      .map(r => r.status === 'lagging' ? `${reconcileLine(r)}${r.notices ? `\n${askText(r.notices).trimEnd()}` : ''}` : `${r.sources.join(', ') || r.root}: ${r.status}${r.error ? ` ${r.error.code}: ${r.error.message}` : r.reason ? ` (${r.reason})` : ''}${r.merged_edits ? `; ${mergedText(r.merged_edits)}` : ''}`);
    return { ok: !results.some(r => r.status === 'needs_user' || r.status === 'failed' || r.blocking), lines };
  } catch (error) {
    return { ok: false, lines: [`sources git-reconcile failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
