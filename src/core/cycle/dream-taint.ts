/**
 * #5575 I2 taint for the dream derivers (ENG-3): the tier of a synthesis or
 * patterns output is the least trusted input placed in the child's prompt,
 * capped at agent_written.
 *
 * - Synthesis: each child reads one transcript. A conversation page
 *   (`gbrain-page://<source>/<slug>`) is that page's stored tier; a corpus
 *   file is the cap its frontmatter names, else agent_written (the user's own
 *   sessions: relayed user turns are agent_written); a file under the meeting
 *   transcripts directory is third-party speech, external_untrusted.
 * - The dream summary page: its tier is the least trusted page it counts or lists; its input edges are the pages it
 *   lists (#10662), at most the summary's link sample, never every page a pass re-collected.
 * - Patterns: each pass's outputs take the least trusted reflection submitted
 *   in that pass (patterns.ts partitions external reflections into their own pass).
 */
import { resolve, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown } from '../markdown.ts';
import { declareDerivation, deriveTrust, derivedWriteTrust, frontmatterTaint, readTaintInputs, type DerivationDeclaration } from '../trust/taint.ts';
import type { TaintInput, TrustTier, WriteTrust } from '../trust/tier.ts';
import { CONVERSATION_PAGE_URI_PREFIX } from './transcript-discovery.ts';

export interface Derivation { trust: WriteTrust; inputs: TaintInput[] }

/** The derivation of every page a synthesis child wrote from one transcript. */
export async function transcriptDerivation(engine: Pick<BrainEngine, 'executeRaw'>, transcript: { filePath: string; content?: string } | undefined,
  meetingTranscriptsDir?: string | null): Promise<Derivation> {
  const channel = 'derive:synthesize';
  if (!transcript) return { trust: derivedWriteTrust({ channel, inputs: [], lowerTo: ['unknown'] }), inputs: [] };
  const sourceUri = transcript.filePath;
  if (sourceUri.startsWith(CONVERSATION_PAGE_URI_PREFIX)) {
    const rest = sourceUri.slice(CONVERSATION_PAGE_URI_PREFIX.length);
    const cut = rest.indexOf('/');
    return deriveTrust(engine, [{ table: 'pages', sourceId: rest.slice(0, cut), slug: rest.slice(cut + 1) }], { channel, sourceUri });
  }
  const meeting = !!meetingTranscriptsDir && resolve(sourceUri).startsWith(resolve(meetingTranscriptsDir) + sep);
  let cap: TrustTier = meeting ? 'external_untrusted' : 'agent_written';
  if (!meeting && transcript.content) {
    try { cap = frontmatterTaint(parseMarkdown(transcript.content).frontmatter) ?? cap; } catch { cap = 'unknown'; }
  }
  return { trust: derivedWriteTrust({ channel, inputs: [], lowerTo: [cap], sourceUri }), inputs: [] };
}

/** The derivation of a page written from several transcripts (the unmanaged quote-repair writeback): the least trusted of them. */
export async function transcriptsDerivation(engine: Pick<BrainEngine, 'executeRaw'>, transcripts: Array<{ filePath: string; content?: string }>,
  meetingTranscriptsDir?: string | null): Promise<Derivation> {
  const each = await Promise.all(transcripts.map(t => transcriptDerivation(engine, t, meetingTranscriptsDir)));
  if (each.length === 1) return each[0];
  const inputs = each.flatMap(d => d.inputs);
  return { inputs, trust: derivedWriteTrust({ channel: 'derive:synthesize', inputs, lowerTo: each.length ? each.map(d => d.trust.tier) : ['unknown'] }) };
}

/** Synthesis output refs with the derivation of the transcript each was written from (the unmanaged provenance stamp). */
export async function withTranscriptTaint<R extends { raw_source?: string }>(engine: BrainEngine, refs: R[],
  transcripts: Array<{ filePath: string; content: string }>, meetingTranscriptsDir?: string | null): Promise<Array<R & { derivation: Derivation }>> {
  const byPath = new Map(transcripts.map(t => [t.filePath, t]));
  const out: Array<R & { derivation: Derivation }> = [];
  for (const ref of refs) {
    const transcript = ref.raw_source ? byPath.get(ref.raw_source) ?? { filePath: ref.raw_source } : undefined;
    out.push({ ...ref, derivation: await transcriptDerivation(engine, transcript, meetingTranscriptsDir) });
  }
  return out;
}

/**
 * The dream summary page's derivation. The tier is the least trusted page it counts or lists; the input edges are the
 * pages it lists, because a managed pass re-collects every completed child and its count can pass the derivation edge
 * limit (#10662).
 */
export async function summaryDerivation(engine: BrainEngine, sourceId: string, counted: string[], listed: string[]): Promise<Derivation & { declaration: DerivationDeclaration }> {
  const ref = (slug: string) => ({ table: 'pages' as const, sourceId, slug });
  const [{ trust }, inputs] = await Promise.all([deriveTrust(engine, [...counted, ...listed].map(ref), { channel: 'derive:synthesize' }), readTaintInputs(engine, listed.map(ref))]);
  return { trust, inputs, declaration: declareDerivation(trust, inputs) };
}

/** One patterns pass's derivation: every reflection submitted in its prompt. */
export function patternsDerivation(submitted: Array<{ taint?: TaintInput }>): Derivation & { declaration: DerivationDeclaration } {
  const inputs = submitted.flatMap(r => (r.taint ? [r.taint] : []));
  const trust = derivedWriteTrust({ channel: 'derive:patterns', inputs, lowerTo: inputs.length < submitted.length ? ['unknown'] : [] });
  return { trust, inputs, declaration: declareDerivation(trust, inputs) };
}

const WIKILINK_RE = /\[\[([^\[\]|#]+)(?:[|#][^\[\]]*)?\]\]/g;

/** Extract normalized cited reflection slugs from markdown text (wikilinks and boundary-matched slug mentions). */
export function extractCitedSlugs(text: string, candidates: readonly string[]): Set<string> {
  const cited = new Set<string>();
  if (!text || !candidates.length) return cited;
  const candidateByLower = new Map<string, string>();
  for (const slug of candidates) {
    const lower = slug.trim().toLowerCase();
    if (lower) candidateByLower.set(lower, slug);
  }
  for (const match of text.matchAll(WIKILINK_RE)) {
    const raw = (match[1] ?? '').trim().replace(/\.md$/i, '').toLowerCase();
    const hit = candidateByLower.get(raw);
    if (hit) cited.add(hit);
  }
  const lowerText = text.toLowerCase();
  for (const [lowerSlug, slug] of candidateByLower) {
    if (cited.has(slug)) continue;
    let idx = lowerText.indexOf(lowerSlug);
    while (idx >= 0) {
      const before = idx > 0 ? lowerText[idx - 1]! : '';
      const after = idx + lowerSlug.length < lowerText.length ? lowerText[idx + lowerSlug.length]! : '';
      const boundaryBefore = !before || !/[a-z0-9_/-]/.test(before);
      const boundaryAfter = !after || !/[a-z0-9_/-]/.test(after);
      if (boundaryBefore && boundaryAfter) {
        cited.add(slug);
        break;
      }
      idx = lowerText.indexOf(lowerSlug, idx + 1);
    }
  }
  return cited;
}

/**
 * #13501: Per-page derivation for a pattern page written during a patterns pass.
 * Trust tier stays conservative over every reflection placed in the prompt (ENG-3),
 * while recorded `derivation_inputs` narrow to the reflections the page actually cites
 * (falling back fail-closed to all submitted reflections if the page cites none).
 */
export function patternsPageDerivation(
  submitted: Array<{ slug: string; taint?: TaintInput }>,
  pageText: string,
): Derivation & { declaration: DerivationDeclaration } {
  const allInputs = submitted.flatMap(r => (r.taint ? [r.taint] : []));
  const trust = derivedWriteTrust({ channel: 'derive:patterns', inputs: allInputs, lowerTo: allInputs.length < submitted.length ? ['unknown'] : [] });
  const citedSlugs = extractCitedSlugs(pageText, submitted.map(r => r.slug));
  const citedInputs = citedSlugs.size
    ? submitted.filter(r => citedSlugs.has(r.slug)).flatMap(r => (r.taint ? [r.taint] : []))
    : [];
  const inputs = citedInputs.length ? citedInputs : allInputs;
  return { trust, inputs, declaration: declareDerivation(trust, inputs) };
}
