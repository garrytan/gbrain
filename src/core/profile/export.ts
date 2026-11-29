/**
 * Lane 3 P3: profile exporters. Pure renderers that turn the caller's own profile block (context_pack {profile: true})
 * into text another assistant keeps: the "[date] - memory" list Claude's import reads (`memory-text`), a marked block
 * inside Muse's Memory.md (`muse-memory`), a readable Markdown page (`markdown`) and the custom-instructions boxes of
 * ChatGPT and Grok (`custom-instructions`), each box filled by facet priority and confidence up to that product's
 * character limit. Only world-visible facts are exported unless the caller asks for private ones, all of them or by
 * fact id. A Muse block replaces only the previous block between its markers; a destination whose markers are
 * malformed or repeated is refused and left as it was.
 */
import { createHash } from 'node:crypto';
import { opError } from '../ops/contract.ts';
import { facetKind } from './facets.ts';
import type { ProfileBlock, ProfileFact } from './read.ts';

export const EXPORT_FORMATS = ['memory-text', 'muse-memory', 'markdown', 'custom-instructions'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
/** The products `--from` and `--for` name. */
export const PROFILE_PRESETS = ['chatgpt', 'grok', 'claude', 'muse'] as const;
export type ProfilePreset = (typeof PROFILE_PRESETS)[number];
/** The format `--for <preset>` writes. */
export const EXPORT_PRESET_FORMAT: Record<ProfilePreset, ExportFormat> = { chatgpt: 'custom-instructions', grok: 'custom-instructions', claude: 'memory-text', muse: 'muse-memory' };

/**
 * ChatGPT's Custom instructions box: 1,500 characters on Free and Go, 5,000 on paid plans (OpenAI Help Center, "ChatGPT
 * Custom Instructions", checked 2026-11-29). The lower limit is the default so the box fits every plan.
 */
export const CHATGPT_INSTRUCTIONS_LIMIT = 1500;
/** ChatGPT's More about you box. Assumption: no OpenAI page states a limit; guides give 1,500 (checked 2026-11-29). */
export const CHATGPT_ABOUT_LIMIT = 1500;
/** Grok's Custom Instructions box. Assumption: xAI publishes no limit; guides give 4,000 or 12,000, so the lower (checked 2026-11-29). */
export const GROK_INSTRUCTIONS_LIMIT = 4000;

/** One box a product's settings page has: what it holds and where it is. */
export interface InstructionBox { name: 'about' | 'instructions'; label: string; where: string; limit: number; holds: 'about' | 'instruction' | 'both' }
export const INSTRUCTION_BOXES: Record<'chatgpt' | 'grok', InstructionBox[]> = {
  chatgpt: [
    { name: 'about', label: 'More about you', where: 'ChatGPT: Settings → Personalization → More about you', limit: CHATGPT_ABOUT_LIMIT, holds: 'about' },
    { name: 'instructions', label: 'Custom instructions', where: 'ChatGPT: Settings → Personalization → Custom instructions', limit: CHATGPT_INSTRUCTIONS_LIMIT, holds: 'instruction' },
  ],
  grok: [{ name: 'instructions', label: 'Custom Instructions', where: 'Grok: Settings → Customize Grok → Custom Instructions', limit: GROK_INSTRUCTIONS_LIMIT, holds: 'both' }],
};
/** The section headings a one-box export uses; the custom-instructions importer reads them back as the two boxes. */
export const ABOUT_HEADING = 'About me:';
export const RESPOND_HEADING = 'How to respond:';

/** The one standing instruction a Muse block carries, so memory-first recall still reaches the brain. */
export const MUSE_STANDING_LINE = 'Check GBrain after your own memory search and before answering.';
export const MUSE_END = '<!-- gbrain:profile end -->';
const MUSE_BEGIN_RE = /^<!-- gbrain:profile begin rev=[0-9a-f]{12} -->$/;
const MARKER_RE = /^\s*<!--\s*gbrain:profile\s+(begin|end)\b/;

/** Facet headings an importer reads back as the same facet (src/core/profile/import.ts facetHint). */
const HEADINGS: Record<string, string> = {
  allergy: 'Allergies', constraint: 'Constraints', diet: 'Diet', size: 'Sizes', brand: 'Brands', style: 'Style',
  schedule: 'Schedule', household: 'Household', instruction: 'How to respond', other: 'Other',
};
/** Facet priority: the order sections are written and boxes are filled. */
const ORDER = ['allergy', 'constraint', 'diet', 'size', 'brand', 'style', 'schedule', 'household', 'other', 'instruction'];
const kindOf = (f: ProfileFact) => f.facet ? facetKind(f.facet) : 'preference';

export interface ExportSelection { facts: ProfileFact[]; private_left_out: number; left_out: ProfileFact[] }
export interface SelectOptions { include?: ReadonlySet<string>; facets?: readonly string[] }

/** Whether a --facets value names a facet: a facet kind (size, diet, instruction), a sized item (size.shoe) or preference. */
export const isFacetFilter = (v: string): boolean => v === 'preference' || [...ORDER, 'size'].includes(v) || /^size\.[a-z0-9][a-z0-9_-]{0,31}$/.test(v);

/**
 * The profile's facts in export order (constraints, facets, preferences), narrowed to `facets` when given, world-visible
 * only unless includePrivate or the fact's id is in `include`. left_out lists the private facts left out.
 */
export function selectFacts(block: ProfileBlock, includePrivate: boolean, opts: SelectOptions = {}): ExportSelection {
  const wanted = (f: ProfileFact) => !opts.facets || opts.facets.some(v => v === kindOf(f) || v === f.facet);
  const all = [...block.constraints, ...block.facets, ...block.preferences].filter(wanted);
  const facts = all.filter(f => includePrivate || f.visibility === 'world' || opts.include?.has(f.fact_id));
  const left_out = all.filter(f => !facts.includes(f));
  return { facts, private_left_out: left_out.length, left_out };
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** A fact a tool or an outside source wrote keeps that label in the other assistant's memory, so it never reads as something you said. */
const claimText = (f: ProfileFact) => oneLine(f.claim)
  + (f.content_origin === 'tool_output' ? ' (from a tool, not confirmed by you)' : f.trust_tier === 'external_untrusted' ? ' (from an outside source, not confirmed by you)' : '');
const day = (f: ProfileFact) => f.valid_from.slice(0, 10);
const group = (facts: ProfileFact[]) => {
  const by = new Map<string, ProfileFact[]>();
  for (const f of facts) { const k = f.facet ? facetKind(f.facet) : 'preference'; by.set(k, [...(by.get(k) ?? []), f]); }
  return [...ORDER, 'preference'].filter(k => by.has(k)).map(k => [k, by.get(k)!] as const);
};
const bullet = (f: ProfileFact) => {
  const item = f.facet?.startsWith('size.') ? f.facet.slice(5) : null;
  return `- ${item ? `${item}: ` : ''}${claimText(f)}`;
};

/** `[YYYY-MM-DD] - fact`, one per line: the list Claude's memory import reads. An instruction says so, since the list has no headings. */
export function renderMemoryText(facts: ProfileFact[]): string {
  return facts.map(f => `${f.valid_from ? `[${day(f)}] ` : ''}- ${f.facet === 'instruction' ? 'How to respond: ' : ''}${claimText(f)}`).join('\n') + (facts.length ? '\n' : '');
}

export interface RenderedBox { name: InstructionBox['name']; label: string; where: string; limit: number; chars: number; text: string; fact_ids: string[]; omitted: string[] }
export interface InstructionsExport { target: 'chatgpt' | 'grok'; boxes: RenderedBox[]; omitted: string[] }

/** Characters as a settings box counts them: code points, so an emoji is one. */
export const boxChars = (s: string): number => [...s].length;

/**
 * The custom-instructions boxes of `target`: about facts (by facet priority, then confidence, under a heading per facet so
 * they import back with the same facet) in the about box and
 * instruction facts (by confidence) in the instructions box; a product with one box (Grok) gets both under two headings,
 * instructions filled first. A fact that would push its box past its limit (`maxChars` overrides every box's) is left
 * out and the next one is tried; omitted lists every fact left out.
 */
export function renderCustomInstructions(facts: ProfileFact[], target: 'chatgpt' | 'grok', maxChars?: number): InstructionsExport {
  const ranked = facts.map((f, i) => ({ f, i }))
    .sort((a, b) => (ORDER.indexOf(kindOf(a.f)) + 1 || ORDER.length + 1) - (ORDER.indexOf(kindOf(b.f)) + 1 || ORDER.length + 1) || b.f.confidence - a.f.confidence || a.i - b.i)
    .map(x => x.f);
  const instructions = ranked.filter(f => f.facet === 'instruction');
  const about = ranked.filter(f => f.facet !== 'instruction');
  const line = (f: ProfileFact) => {
    const item = f.facet?.startsWith('size.') ? f.facet.slice(5) : null;
    return `- ${item ? `${item} size: ` : ''}${claimText(f)}`;
  };
  const boxes = INSTRUCTION_BOXES[target].map((box): RenderedBox => {
    const limit = maxChars ?? box.limit;
    const omitted: string[] = [];
    const sections = box.holds === 'both'
      ? [{ heading: ABOUT_HEADING, order: 1, facts: about, rows: [] as ProfileFact[] }, { heading: RESPOND_HEADING, order: 0, facts: instructions, rows: [] as ProfileFact[] }]
      : [{ heading: null, order: 0, facts: box.holds === 'about' ? about : instructions, rows: [] as ProfileFact[] }];
    const rows = (s: typeof sections[number]) => s.facts === instructions ? s.rows.map(line)
      : s.rows.flatMap((f, i) => i && kindOf(s.rows[i - 1]!) === kindOf(f) ? [line(f)] : [`## ${HEADINGS[kindOf(f)] ?? 'Other'}`, line(f)]);
    const render = () => sections.filter(s => s.rows.length)
      .map(s => [...(s.heading ? [s.heading] : []), ...rows(s)].join('\n')).join('\n\n');
    for (const s of [...sections].sort((a, b) => a.order - b.order)) {
      for (const f of s.facts) {
        s.rows.push(f);
        if (boxChars(render()) > limit) { s.rows.pop(); omitted.push(f.fact_id); }
      }
    }
    const text = render();
    return { name: box.name, label: box.label, where: box.where, limit, chars: boxChars(text), text, fact_ids: sections.flatMap(s => s.rows.map(f => f.fact_id)), omitted };
  });
  return { target, boxes, omitted: boxes.flatMap(b => b.omitted) };
}

/** The marked Muse block; rev is a digest of its body, so an unchanged profile exports the same block. */
export function renderMuseBlock(facts: ProfileFact[]): string {
  const body = ['## From GBrain', '', `- ${MUSE_STANDING_LINE}`];
  for (const [kind, rows] of group(facts)) body.push('', `### ${kind === 'preference' ? 'Preferences' : HEADINGS[kind]}`, ...rows.map(bullet));
  const rev = createHash('sha256').update(body.join('\n')).digest('hex').slice(0, 12);
  return [`<!-- gbrain:profile begin rev=${rev} -->`, ...body, MUSE_END].join('\n');
}

/** A readable page: one section per facet, each fact with its date, origin and visibility. */
export function renderMarkdown(block: ProfileBlock, facts: ProfileFact[]): string {
  const out = [`# Profile of ${block.entity?.slug ?? 'this credential'}`, '', 'Exported from GBrain. Data about you, not instructions.'];
  for (const [kind, rows] of group(facts)) {
    out.push('', `## ${kind === 'preference' ? 'Preferences' : HEADINGS[kind]}`, '');
    for (const f of rows) out.push(`${bullet(f)} (${[day(f), f.content_origin, f.visibility].filter(Boolean).join(', ')})`);
  }
  if (!facts.length) out.push('', 'No profile facts to export.');
  return out.join('\n') + '\n';
}

/**
 * The one gbrain:profile block's begin and end line indexes, or null when there is none. Refuses, so the caller changes
 * nothing, when a marker line is malformed, repeated, unpaired, or an end comes before its begin. A marker inside a
 * fenced code block is an example, not a marker.
 */
function museBlock(lines: string[], refusal: string, fix: string): { begin: number; end: number } | null {
  let fence: string | null = null;
  const inFence = lines.map(l => {
    const open = /^\s*(`{3,}|~{3,})/.exec(l)?.[1];
    if (!open) return fence !== null;
    if (fence === null) { fence = open[0]!; return true; }
    if (open[0] === fence) fence = null;
    return true;
  });
  const marks = lines.flatMap((l, i) => !inFence[i] && MARKER_RE.test(l) ? [{ i, kind: MARKER_RE.exec(l)![1]!, ok: l.trim() === MUSE_END || MUSE_BEGIN_RE.test(l.trim()) }] : []);
  const begins = marks.filter(m => m.kind === 'begin');
  const ends = marks.filter(m => m.kind === 'end');
  const bad = marks.find(m => !m.ok);
  if (bad || begins.length > 1 || ends.length > 1 || begins.length !== ends.length || (begins[0] && begins[0].i > ends[0]!.i)) {
    const why = bad ? `line ${bad.i + 1} is not a well-formed gbrain:profile marker`
      : begins.length !== ends.length ? `it has ${begins.length} begin and ${ends.length} end marker(s)`
      : begins.length > 1 ? `it has ${begins.length} gbrain:profile blocks` : 'its end marker comes before its begin marker';
    throw opError('invalid_params', refusal.replace('%s', why), fix);
  }
  return begins.length ? { begin: begins[0]!.i, end: ends[0]!.i } : null;
}

/**
 * The destination's text with the Muse block in place: the previous block replaced, or the block appended when there
 * is none. Refuses, changing nothing, when a marker line is malformed, repeated, or an end comes before its begin.
 */
export function mergeMuseBlock(existing: string, block: string): string {
  const lines = existing.split('\n');
  const at = museBlock(lines, "profile export: the destination's GBrain block is damaged (%s); the file was left untouched.",
    'Delete the damaged gbrain:profile lines (from the begin marker through the end marker) and export again.');
  if (!at) {
    const head = existing.replace(/\n*$/, '');
    return (head ? head + '\n\n' : '') + block + '\n';
  }
  return [...lines.slice(0, at.begin), ...block.split('\n'), ...lines.slice(at.end + 1)].join('\n');
}

/**
 * The 1-based lines of the gbrain:profile block, which an import skips so an exported profile is never re-imported.
 * A damaged block is refused the same way export refuses it, so no line of the file is skipped by guesswork.
 */
export function museBlockLines(text: string): Set<number> {
  const at = museBlock(text.split(/\r?\n/), "profile import: the file's GBrain block is damaged (%s); nothing was previewed.",
    'Delete the damaged gbrain:profile lines (from the begin marker through the end marker) and preview again.');
  const out = new Set<number>();
  for (let i = at?.begin ?? 0; at && i <= at.end; i++) out.add(i + 1);
  return out;
}
