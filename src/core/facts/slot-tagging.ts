/**
 * GBRA-574 + GST-4795: conversation fact slots, tagged after extraction. The main extraction call never asks for a slot
 * (asking cost wishes and preferences); this second, small call reads only the facts the main call produced whose
 * entity is a live entity page named exactly (an exact page or alias match, or subject inference) across all entity
 * types (person, company, organization, project, team, product, deal, fund, etc.) or a name key the window kept for a
 * full name with no page (facts.unbacked_entity_keys), and tags each with at most one single-valued or scoped slot
 * (facts/slots.ts). A failed call leaves the facts without slots; abort and an exhausted budget propagate.
 */
import { chat, isAvailable } from '../ai/gateway.ts';
import { isAIInvocationPolicyError } from '../ai/invocation-guard.ts';
import { BudgetExhausted } from '../budget/budget-tracker.ts';
import type { BrainEngine } from '../engine.ts';
import { fallbackSlugify, isFactEntityPage, retiredPageSql } from '../entities/resolve.ts';
import { privatePagesFilterFragment, withoutCallerAccess } from '../search/private-visibility.ts';
import { getFactsExtractionModel } from './extract.ts';
import { normalizeSlot, slotBaseDimension } from './slots.ts';

/** Dimensions SLOT_TAG_SYSTEM instructs the conversation slot tagger to emit. */
export const TAGGED_SLOT_DIMENSIONS = [
  'location', 'employer', 'role', 'team', 'manager', 'compensation',
  'status', 'plan', 'valuation', 'budget', 'lead', 'vendor',
] as const;
const TAGGED_SLOT_SET: ReadonlySet<string> = new Set(TAGGED_SLOT_DIMENSIONS);

/** Kinds that can state a single-valued entity attribute or transition. */
const SLOT_KINDS: ReadonlySet<string> = new Set(['fact', 'event']);
/** Characters of one fact the tagging call sees; the main call returns at most 10 facts a window. */
export const SLOT_TAG_FACT_CHARS = 400;
export const SLOT_TAG_MAX_FACTS = 10;
export const SLOT_TAG_MAX_TOKENS = 400;

export const SLOT_TAG_SYSTEM = [
  'You tag facts about entities (people, companies, organizations, projects, teams, products) with one single-valued',
  'slot when the fact states one:',
  '- location: where a person lives/is based, or a company/organization headquarters (HQ). Not trips, visits, or branch offices.',
  '- employer: which organization employs a person.',
  '- role: a person\'s job title or role.',
  '- team: a person\'s team, department, division, or squad.',
  '- manager: who a person reports to (manager or supervisor).',
  '- compensation: a person\'s salary, pay, wage, or stipend.',
  '- status: an entity, project, or deal stage, phase, or lifecycle status (e.g. Seed, Series B, Beta, Active, Paused).',
  '- plan: a subscription plan, tier, or package (e.g. Starter, Pro, Enterprise).',
  '- valuation: a company\'s valuation or market cap.',
  '- budget: an entity, project, or team budget or spending cap.',
  '- lead: who leads, heads, or runs a project/team/organization or a specific function (set "scope" to the function, e.g. "ops", "engineering",',
  '  "security", "design"; omit "scope" only for the entity\'s single overall lead).',
  '- vendor: an entity\'s primary vendor, supplier, or provider (set "scope" to the category/function when stated,',
  '  e.g. "cloud", "payroll", "logistics", "billing"; omit "scope" only for a single entity-level primary vendor).',
  'Each input line is "<n>. [<entity> (<type>)] <fact>" (or "<n>. [<entity>] <fact>"). Reply with JSON only:',
  '{"slots":[{"i":<n>,"dimension":"<dim>","value":"<the value alone>","scope":"<optional function/category for lead or vendor>"}]}',
  'with one entry for each fact that states a slot for the bracketed entity, and nothing for every other fact.',
  '- The value must belong to the bracketed entity and be stated by the fact.',
  '- A fact saying the value changed (moved, relocated, joined, promoted, switched, took over, replaced, upgraded)',
  '  carries the new value. A fact that only ends a value ("left the company") or states a past one ("used to ...") has no slot.',
  '- Reported state updates ("heard that X moved to Y", "colleague reported X joined Y", "office news: X took over")',
  '  still carry their slot. No slot for unconfirmed speculation, guesses, plans, wishes, trips, visits, branch offices,',
  '  street addresses, policies, advisors, board seats, concurrent projects, or multi-valued lists.',
  '- For lead or vendor, tag ONLY when the bracketed entity is the project, team, or organization being led or supplied',
  '  (not the person leading it or the vendor supplying it), and ALWAYS set "scope" when the fact names a specific function',
  '  or category (e.g. operations lead -> dimension "lead", scope "ops"; cloud hosting vendor -> dimension "vendor", scope "cloud")',
  '  so distinct functions stay separate.',
  '- At most one slot per fact.',
].join('\n');

const SLOT_TAG_SCHEMA = { name: 'slot_tagging', schema: {
  type: 'object',
  properties: {
    slots: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer' },
          dimension: { type: 'string', enum: [...TAGGED_SLOT_DIMENSIONS] },
          scope: { type: 'string' },
          value: { type: 'string' },
        },
        required: ['i', 'dimension', 'value'],
      },
    },
  },
  required: ['slots'],
} };

/** The longest input one tagging call sends, for cost bounds. */
export const SLOT_TAG_INPUT_CHARS = SLOT_TAG_SYSTEM.length + SLOT_TAG_MAX_FACTS * (SLOT_TAG_FACT_CHARS + 120);

type TaggableRow = {
  fact: string;
  kind?: string | null;
  entity_slug?: string | null;
  dimension?: string | null;
  value?: string | null;
  visibility?: string | null;
  attributed_to?: string | null;
};

interface EntityPageRow {
  slug: string;
  title: string | null;
  type: string | null;
  world_readable: boolean;
}

/**
 * Returns `rows` with a slot on each fact the model tagged (tagged rows are copies). `exact[i]` says row i's entity was
 * named exactly; `unbacked` maps a row whose entity is a name key this window kept to the extractor's name for it, which
 * the call shows in brackets. Live entity pages of any entity type (person, company, organization, project, team,
 * product, etc.) are eligible; retired pages, non-entity documents (notes, meetings, conversations), and private pages
 * referenced by world-visibility facts are skipped. `called` says a tagging call went out, `failed` that it errored or
 * its reply could not be read.
 */
export async function tagSlots<T extends TaggableRow>(engine: BrainEngine, sourceId: string, rows: T[], exact: readonly boolean[],
  abortSignal?: AbortSignal, unbacked?: ReadonlyMap<number, string>): Promise<{ rows: T[]; called: boolean; failed: boolean }> {
  const picked = rows.map((row, i) => ({ row, i }))
    .filter(({ row, i }) => (exact[i] || unbacked?.has(i)) && row.entity_slug && SLOT_KINDS.has(row.kind ?? 'fact') && row.attributed_to !== 'assistant');
  if (!picked.length) return { rows, called: false, failed: false };
  const exactSlugs = [...new Set(picked.filter(p => exact[p.i]).map(p => p.row.entity_slug!))];
  const entityPages = new Map<string, { label: string; restricted: boolean }>();
  if (exactSlugs.length) {
    const worldReadableSql = withoutCallerAccess(() => privatePagesFilterFragment('p'));
    const pageRows = await engine.executeRaw<EntityPageRow>(
      `SELECT p.slug, p.title, p.type, (${worldReadableSql}) AS world_readable FROM pages p
        WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.slug = ANY($2::text[]) AND NOT ${retiredPageSql('p')}`,
      [sourceId, exactSlugs]);
    for (const p of pageRows) {
      if (!isFactEntityPage(p.slug, p.type)) continue;
      const title = p.title || p.slug;
      const label = p.type ? `${title} (${p.type})` : title;
      entityPages.set(p.slug, { label, restricted: !p.world_readable });
    }
  }
  const named = (p: { row: T; i: number }): string | undefined => {
    if (exact[p.i]) {
      const page = entityPages.get(p.row.entity_slug!);
      if (!page) return undefined;
      if (p.row.visibility === 'world' && page.restricted) return undefined;
      return page.label;
    }
    return unbacked?.get(p.i);
  };
  const candidates = picked.filter(p => named(p)).slice(0, SLOT_TAG_MAX_FACTS);
  if (!candidates.length) return { rows, called: false, failed: false };
  const model = await getFactsExtractionModel(engine);
  if (!isAvailable('chat', model)) return { rows, called: false, failed: false };

  const lines = candidates.map((c, n) => `${n + 1}. [${named(c)}] ${c.row.fact.replace(/\s+/g, ' ').slice(0, SLOT_TAG_FACT_CHARS)}`);
  let text: string;
  try {
    const result = await chat({ model, system: SLOT_TAG_SYSTEM, messages: [{ role: 'user', content: lines.join('\n') }],
      maxTokens: SLOT_TAG_MAX_TOKENS, thinking: 'off', abortSignal, responseSchema: SLOT_TAG_SCHEMA, cacheSystem: true });
    if (result.stopReason === 'length') return { rows, called: true, failed: true };
    text = result.text;
  } catch (err) {
    if (isAIInvocationPolicyError(err) || err instanceof BudgetExhausted || abortSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
    return { rows, called: true, failed: true };
  }
  let slots: unknown;
  try {
    slots = (JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as { slots?: unknown }).slots;
  } catch {
    return { rows, called: true, failed: true };
  }
  if (!Array.isArray(slots)) return { rows, called: true, failed: true };
  const NON_SELF_RELATIONS: ReadonlySet<string> = new Set(['lead', 'vendor', 'manager', 'employer']);
  const out = [...rows];
  const tagged = new Set<number>();
  for (const s of slots as Array<{ i?: unknown; dimension?: unknown; value?: unknown; scope?: unknown }>) {
    const c = typeof s?.i === 'number' && Number.isInteger(s.i) ? candidates[s.i - 1] : undefined;
    if (!c || tagged.has(c.i)) continue;
    const slot = normalizeSlot(s.dimension, s.value, c.row.entity_slug, s.scope);
    const base = slot ? slotBaseDimension(slot.dimension) : '';
    if (!slot || !TAGGED_SLOT_SET.has(base)) continue;
    if (NON_SELF_RELATIONS.has(base)) {
      const entityTail = c.row.entity_slug!.split('/').pop() ?? '';
      const valSlug = fallbackSlugify(slot.value) ?? '';
      if (valSlug && entityTail && valSlug === entityTail) continue;
    }
    tagged.add(c.i);
    out[c.i] = { ...c.row, ...slot };
  }
  return { rows: out, called: true, failed: false };
}
