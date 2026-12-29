import type { BrainEngine } from '../core/engine.ts';
import { pausedConversationReceipts } from '../core/extraction-watermark.ts';
import { conversationFallbackModel, retryGate, retrySettings, type RetryRun } from '../core/facts/conversation-retry.ts';
import { resolveConversationNoisePolicy } from '../core/facts/conversation-noise-policy.ts';
import { agentFix } from './doctor/check-fix.ts';

export const pauseFix = () => agentFix(
  ['gbrain', 'extract-conversation-facts', '--source-id', '<SOURCE>', '--slug', '<SLUG>', '--retry-paused', '--dry-run', '--json'],
  'Inspect the pause without making model calls. Ask before removing --dry-run because retrying may cost money.',
  'extraction_input_truncated', { inputs: [
    { name: 'SOURCE', how: 'the source before the colon in the paused sample' },
    { name: 'SLUG', how: 'the page slug after the colon, without the diagnostic suffix' },
  ] });

export async function activeConversationPauses(engine: BrainEngine): Promise<number[]> {
  const candidates = await pausedConversationReceipts(engine);
  if (!candidates.length) return [];
  const { findFreshExtractionOutcomes } = await import('./extract-conversation-facts.ts');
  const policy = await resolveConversationNoisePolicy(engine);
  const fallback = await conversationFallbackModel(engine);
  const active: number[] = [];
  const sources = new Map<string, RetryRun>();
  for (const row of candidates) {
    const sourceId = row.source_id;
    let run = sources.get(sourceId);
    if (!run) {
      const settings = retrySettings(engine, sourceId, policy.scrubberMode, fallback, false);
      run = { engine, sourceId, settings: () => settings, result: {}, dryRun: true, full: false };
      sources.set(sourceId, run);
    }
    const page = await engine.getPage(row.slug, { sourceId });
    if (!page || page.deleted_at || page.id !== Number(row.page_id)) continue;
    const tokens = new Map<string, string>();
    const outcomes = await findFreshExtractionOutcomes(engine, sourceId, [page], { tokens, scrubberMode: policy.scrubberMode });
    const version = tokens.get(page.slug);
    if (!version || outcomes.has(page.slug)) continue;
    const raw = page.frontmatter?.raw_transcript;
    const gate = await retryGate(run, page, version, JSON.parse(row.receipt), typeof raw === 'string' && !!raw.trim());
    if (gate.prior || gate.corrupt) active.push(page.id);
  }
  return active;
}
