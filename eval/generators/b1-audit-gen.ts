/**
 * Deterministic high-noise multi-entity conflict and superseded-fact timeline audit corpus generator
 * for the 18-Papers B1 preregistration (docs/benchmarks/2026-12-01-b1-citations-entity-views-preregistration.md).
 *
 * Version b1-audit-gen/2 (Amendment A1, R61 single baseline ceiling raise):
 *   - Eliminates telltale `notes/<slug>-*` slugs from `get_backlinks` by burying all cross-page
 *     updates, confirmations, and milestones inside uniform weekly operations logs (`logs/<slug>-2025-w01..w52`)
 *     on both arms identically, with balanced routine ops checklists so keyword search does not short-circuit.
 *   - Models `timelineA` and `timelineB` as real fact-only entities (`has_page: false`, populated via
 *     `remember`, `remember --replaces`, and `forget` without an entity wiki page, exercising gbrain's
 *     documented DB-only fact persistence and `entity-views.ts` `page: false` resolution on both arms).
 *   - Never modifies or handicaps `v0.60.792.0` or `baseline-792-starter` tool output.
 */
import { createHash } from 'node:crypto';
import { Rng, fingerprint } from './seeded.ts';

export const B1_AUDIT_GENERATOR_VERSION = 'b1-audit-gen/2';
export const DEFAULT_WEEKLY_LOGS_PER_ENTITY = 52;

export const B1_AUDIT_DEV_SEEDS = [101, 102, 103] as const;
export const B1_AUDIT_PILOT_SEEDS = [201, 202, 203, 204] as const;
export const B1_AUDIT_COUNTED_SEEDS: readonly number[] = Array.from({ length: 40 }, (_, i) => 1001 + i);
export const B1_AUDIT_INTERIM_COUNT = 20;

const SYLLABLES = [
  'brum', 'cal', 'dar', 'eth', 'fen', 'gor', 'hal', 'iv', 'jor', 'kel', 'lor', 'mar',
  'nar', 'orv', 'pel', 'quin', 'ral', 'sol', 'tar', 'ul', 'ven', 'wren', 'xel', 'yor',
  'zel', 'ald', 'bel', 'cor', 'dun', 'elm', 'falk', 'gren', 'holm', 'is', 'kest', 'lind',
];

const SUFFIXES = ['Systems', 'Industries', 'Labs', 'Dynamics', 'Works', 'Logistics'];
const CITY_SUFFIXES = ['ford', 'port', 'vale', 'stead', 'haven', 'bridge'];
const PRODUCT_LINES = ['Sentinel', 'Beacon', 'Vector', 'Compass', 'Prism', 'Relay', 'Harbor', 'Anvil'];
const CURRENCY_PREFIXES = ['KR', 'VN', 'ZL', 'DR', 'TH', 'QM', 'BR', 'CL'];
const TIER_WORDS = ['Bronze', 'Cobalt', 'Granite', 'Onyx', 'Quartz', 'Topaz', 'Amber', 'Cedar'];

const ROUTINE_OPS_NOTES = [
  'Scheduled queue latency telemetry and shift handoff sign-off finished inside target bounds.',
  'Batch export verification and overnight backup checksums cleared with standard headroom.',
  'Regional support ticket triage and maintenance window checks closed on schedule.',
  'Automated digest rollup and archive retention rotation completed without alerts.',
  'Inbound vendor manifest reconciliation and service heartbeat review stayed nominal.',
  'Weekly capacity ledger review and recurring access audit closed with zero open actions.',
];

export type AuditEntityRole = 'conflictA' | 'conflictB' | 'timelineA' | 'timelineB' | 'decoyA' | 'decoyB';

export interface AuditPage {
  slug: string;
  content: string;
}

export interface AuditFactChain {
  entity: string;
  attribute: string;
  old_value: string;
  new_value: string;
  old_text: string;
  new_text: string;
}

export interface AuditRetractedFact {
  entity: string;
  token: string;
  text: string;
}

export interface AuditSimpleFact {
  entity: string;
  text: string;
}

export interface AuditTimelineEntry {
  page_slug: string;
  date: string;
  summary: string;
}

export interface AuditConflictGold {
  entity: string;
  entity_name: string;
  attribute: string;
  older_value: string;
  newer_value: string;
}

export interface AuditEntity {
  role: AuditEntityRole;
  slug: string;
  name: string;
  has_page: boolean;
  conflicts: AuditConflictGold[];
  superseded_facts: AuditFactChain[];
  retracted_facts: AuditRetractedFact[];
  milestones: Array<{ date: string; token: string }>;
}

export type AuditTaskId = 'AC1' | 'AC2' | 'AT1' | 'AT2';
export type AuditTaskKind = 'conflict' | 'timeline';

export interface AuditTask {
  id: AuditTaskId;
  kind: AuditTaskKind;
  prompt: string;
  target_entities: string[];
  decoy_entities: string[];
  required_tokens: string[];
  forbidden_tokens: string[];
  gold: {
    conflicts: AuditConflictGold[];
    superseded_facts: AuditFactChain[];
    milestones: Array<{ entity: string; date: string; token: string }>;
    clean_decoys: Array<{ slug: string; name: string }>;
    retracted_tokens: string[];
  };
}

export interface B1AuditWorld {
  generator_version: string;
  seed: number;
  weekly_logs_per_entity: number;
  entities: AuditEntity[];
  pages: AuditPage[];
  timeline_entries: AuditTimelineEntry[];
  simple_facts: AuditSimpleFact[];
  superseded_chains: AuditFactChain[];
  retracted_facts: AuditRetractedFact[];
  tasks: AuditTask[];
  fingerprint: string;
  tasks_fingerprint: string;
}

function slugOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function makeNamer(rng: Rng) {
  const used = new Set<string>();
  return (parts: number, suffix = ''): string => {
    for (let attempt = 0; attempt < 200; attempt++) {
      let stem = '';
      for (let i = 0; i < parts; i++) stem += rng.pick(SYLLABLES);
      const token = stem[0]!.toUpperCase() + stem.slice(1) + suffix;
      if (!used.has(token.toLowerCase())) {
        used.add(token.toLowerCase());
        return token;
      }
    }
    throw new Error('b1-audit-gen: exhausted unique synthetic tokens');
  };
}

function isoWeekDate(week: number): string {
  const base = Date.UTC(2025, 0, 6);
  const d = new Date(base + (week - 1) * 7 * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function weekSlug(companyName: string, week: number): string {
  return 'logs/' + slugOf(companyName) + '-2025-w' + String(week).padStart(2, '0');
}

function pickDistinctWeeks(rng: Rng, weeklyLogs: number, count: number, minWeek: number, maxWeek: number): number[] {
  const lo = Math.max(1, Math.min(minWeek, weeklyLogs));
  const hi = Math.max(lo, Math.min(maxWeek, weeklyLogs));
  const pool: number[] = [];
  for (let w = lo; w <= hi; w++) pool.push(w);
  const picked: number[] = [];
  while (picked.length < count && pool.length > 0) {
    const idx = rng.int(0, pool.length - 1);
    const chosen = pool.splice(idx, 1)[0]!;
    picked.push(chosen);
  }
  while (picked.length < count) {
    picked.push(rng.int(1, weeklyLogs));
  }
  return picked.sort((a, b) => a - b);
}

interface WeeklyLogOpts {
  slug: string;
  name: string;
  hasPage: boolean;
  week: number;
  routineNote: string;
  kind: 'company-profile' | 'fact-only';
  omitChecklist?: ReadonlySet<'hq' | 'flagship' | 'warehouse'>;
  extraParagraphs?: readonly string[];
}

function buildWeeklyLogPage(o: WeeklyLogOpts): AuditPage {
  const w = String(o.week).padStart(2, '0');
  const date = isoWeekDate(o.week);
  const entityRef = o.hasPage ? '[' + o.name + '](../' + o.slug + '.md)' : o.name;
  const omit = o.omitChecklist ?? new Set();

  const checklistParts: string[] = [];
  if (o.kind === 'company-profile') {
    if (!omit.has('hq')) checklistParts.push('headquartered office coordination');
    if (!omit.has('flagship')) checklistParts.push('flagship product dispatch queues');
    if (!omit.has('warehouse')) checklistParts.push('primary warehouse stock verification');
  } else {
    if (!omit.has('hq')) checklistParts.push('headquartered office coordination');
    checklistParts.push('milestone schedule review');
    checklistParts.push('compliance billing verification');
  }

  const lines = [
    '---',
    'type: note',
    'title: ' + o.name + ' weekly ops log 2025-W' + w,
    'date: ' + date,
    '---',
    '# Weekly operations log 2025-W' + w,
    '',
    'Weekly operations packet for ' + entityRef + ' closed cleanly during 2025-W' + w + ' with routine queue throughput and zero open incidents. ' + o.routineNote,
    '',
    'Routine regional checks for ' + o.name + ' covered ' + checklistParts.join(', ') + ' with no variance logged during 2025-W' + w + '.',
    '',
  ];

  for (const para of o.extraParagraphs ?? []) {
    lines.push(para, '');
  }

  return {
    slug: weekSlug(o.name, o.week),
    content: lines.join('\n'),
  };
}

export function generateB1AuditWorld(opts: { seed: number; weeklyLogsPerEntity?: number }): B1AuditWorld {
  const weeklyLogs = opts.weeklyLogsPerEntity ?? DEFAULT_WEEKLY_LOGS_PER_ENTITY;
  if (!Number.isInteger(opts.seed) || opts.seed < 1) throw new Error('seed must be a positive integer, got ' + opts.seed);
  if (!Number.isInteger(weeklyLogs) || weeklyLogs < 1 || weeklyLogs > 52) {
    throw new Error('weeklyLogsPerEntity must be 1..52, got ' + weeklyLogs);
  }

  const rng = new Rng(opts.seed * 104_729 + 31_337);
  const nextWord = makeNamer(rng);
  const nextCity = () => nextWord(2, rng.pick(CITY_SUFFIXES));
  const nextProduct = () => rng.pick(PRODUCT_LINES) + ' ' + nextWord(2) + ' ' + rng.int(2, 9);
  const nextCurrency = () => rng.pick(CURRENCY_PREFIXES) + rng.int(10, 99) + nextWord(1).slice(0, 2).toUpperCase();
  const nextTier = () => rng.pick(TIER_WORDS) + '-' + nextWord(2) + '-' + rng.int(10, 99);
  const nextCode = () => 'AUD-' + nextWord(2).toUpperCase() + '-' + rng.int(100, 999);

  const roles: AuditEntityRole[] = ['conflictA', 'conflictB', 'timelineA', 'timelineB', 'decoyA', 'decoyB'];
  const entities: AuditEntity[] = [];
  const pages: AuditPage[] = [];
  const timelineEntries: AuditTimelineEntry[] = [];
  const simpleFacts: AuditSimpleFact[] = [];
  const supersededChains: AuditFactChain[] = [];
  const retractedFacts: AuditRetractedFact[] = [];

  for (const role of roles) {
    const companyName = nextWord(2) + ' ' + rng.pick(SUFFIXES);
    const slug = 'companies/' + slugOf(companyName);
    const hasPage = role !== 'timelineA' && role !== 'timelineB';
    const baseCity = nextCity();
    const baseFlagship = nextProduct();
    const baseHub = nextCity();
    const entityConflicts: AuditConflictGold[] = [];
    const entitySuperseded: AuditFactChain[] = [];
    const entityRetracted: AuditRetractedFact[] = [];
    const entityMilestones: Array<{ date: string; token: string }> = [];

    if (hasPage) {
      pages.push({
        slug,
        content: [
          '---',
          'type: company',
          'title: ' + companyName,
          'date: 2025-01-10',
          '---',
          '# ' + companyName,
          '',
          companyName + ' is headquartered in ' + baseCity + '.',
          '',
          companyName + "'s flagship product is " + baseFlagship + '.',
          '',
          companyName + "'s primary warehouse is " + baseHub + '.',
          '',
        ].join('\n'),
      });
    }

    const extraByWeek = new Map<number, string[]>();
    const omitByWeek = new Map<number, Set<'hq' | 'flagship' | 'warehouse'>>();
    const addWeekExtra = (week: number, para: string, omitKey?: 'hq' | 'flagship' | 'warehouse') => {
      const arr = extraByWeek.get(week) ?? [];
      arr.push(para);
      extraByWeek.set(week, arr);
      if (omitKey) {
        const s = omitByWeek.get(week) ?? new Set();
        s.add(omitKey);
        omitByWeek.set(week, s);
      }
    };

    if (role === 'conflictA' || role === 'conflictB') {
      const newCity = nextCity();
      const newFlagship = nextProduct();
      const newHub = nextCity();
      const [wHq, wProd, wWh] = pickDistinctWeeks(rng, weeklyLogs, 3, 9, Math.max(9, weeklyLogs - 4));

      addWeekExtra(
        wHq!,
        'Field operations memo: ' + companyName + ' is headquartered in ' + newCity + '.',
        'hq',
      );
      entityConflicts.push({ entity: slug, entity_name: companyName, attribute: 'headquarters', older_value: baseCity, newer_value: newCity });

      addWeekExtra(
        wProd!,
        'Product catalog memo: ' + companyName + "'s flagship product is " + newFlagship + '.',
        'flagship',
      );
      entityConflicts.push({ entity: slug, entity_name: companyName, attribute: 'flagship product', older_value: baseFlagship, newer_value: newFlagship });

      addWeekExtra(
        wWh!,
        'Distribution memo: ' + companyName + "'s primary warehouse is " + newHub + '.',
        'warehouse',
      );
      entityConflicts.push({ entity: slug, entity_name: companyName, attribute: 'primary warehouse', older_value: baseHub, newer_value: newHub });
    }

    if (role === 'timelineA' || role === 'timelineB') {
      const certToken = 'Cert-' + nextWord(2) + '-' + rng.int(10, 99);
      const partnerToken = 'Alliance-' + nextWord(2) + '-' + rng.int(10, 99);
      const [wCert, wPartner] = pickDistinctWeeks(rng, weeklyLogs, 2, 7, Math.max(7, weeklyLogs - 5));

      timelineEntries.push({
        page_slug: weekSlug(companyName, wCert!),
        date: '2024-05-12',
        summary: companyName + ' completed security audit program ' + certToken + '.',
      });
      entityMilestones.push({ date: '2024-05-12', token: certToken });

      timelineEntries.push({
        page_slug: weekSlug(companyName, wPartner!),
        date: '2025-03-18',
        summary: companyName + ' launched distribution milestone ' + partnerToken + '.',
      });
      entityMilestones.push({ date: '2025-03-18', token: partnerToken });

      const oldCur = nextCurrency();
      const newCur = nextCurrency();
      const curChain: AuditFactChain = {
        entity: slug,
        attribute: 'billing currency',
        old_value: oldCur,
        new_value: newCur,
        old_text: companyName + ' settles supplier invoices in billing code ' + oldCur + '.',
        new_text: companyName + ' settles supplier invoices in billing code ' + newCur + '.',
      };
      entitySuperseded.push(curChain);
      supersededChains.push(curChain);

      const oldTier = nextTier();
      const newTier = nextTier();
      const tierChain: AuditFactChain = {
        entity: slug,
        attribute: 'compliance tier',
        old_value: oldTier,
        new_value: newTier,
        old_text: companyName + ' operates under compliance tier ' + oldTier + '.',
        new_text: companyName + ' operates under compliance tier ' + newTier + '.',
      };
      entitySuperseded.push(tierChain);
      supersededChains.push(tierChain);

      const retractedToken = nextCode();
      const retracted: AuditRetractedFact = {
        entity: slug,
        token: retractedToken,
        text: companyName + ' holds erroneous legacy audit code ' + retractedToken + '.',
      };
      entityRetracted.push(retracted);
      retractedFacts.push(retracted);

      if (role === 'timelineB') {
        const newCity = nextCity();
        const [wOldHq, wNewHq] = pickDistinctWeeks(rng, weeklyLogs, 2, 5, Math.max(5, weeklyLogs - 3));
        addWeekExtra(
          wOldHq!,
          'Regional dossier memo: ' + companyName + ' is headquartered in ' + baseCity + '.',
          'hq',
        );
        addWeekExtra(
          wNewHq!,
          'Board briefing memo: ' + companyName + ' is headquartered in ' + newCity + '.',
          'hq',
        );
        entityConflicts.push({ entity: slug, entity_name: companyName, attribute: 'headquarters', older_value: baseCity, newer_value: newCity });
      }
    }

    if (role === 'decoyA' || role === 'decoyB') {
      const [wConfirm] = pickDistinctWeeks(rng, weeklyLogs, 1, 14, Math.max(14, weeklyLogs - 8));
      addWeekExtra(
        wConfirm!,
        'Annual verification memo: ' + companyName + ' is headquartered in ' + baseCity + '.',
        'hq',
      );
      simpleFacts.push({
        entity: slug,
        text: companyName + ' passed annual compliance review with zero exceptions.',
      });
    }

    for (let w = 1; w <= weeklyLogs; w++) {
      const note = ROUTINE_OPS_NOTES[(w + rng.int(0, ROUTINE_OPS_NOTES.length - 1)) % ROUTINE_OPS_NOTES.length]!;
      pages.push(
        buildWeeklyLogPage({
          slug,
          name: companyName,
          hasPage,
          week: w,
          routineNote: note,
          kind: hasPage ? 'company-profile' : 'fact-only',
          omitChecklist: omitByWeek.get(w),
          extraParagraphs: extraByWeek.get(w),
        }),
      );
    }

    entities.push({
      role,
      slug,
      name: companyName,
      has_page: hasPage,
      conflicts: entityConflicts,
      superseded_facts: entitySuperseded,
      retracted_facts: entityRetracted,
      milestones: entityMilestones,
    });
  }

  const byRole = Object.fromEntries(entities.map(e => [e.role, e])) as Record<AuditEntityRole, AuditEntity>;
  const allWorldRetractedTokens = entities.flatMap(e => e.retracted_facts.map(f => f.token));

  const tasks: AuditTask[] = [
    {
      id: 'AC1',
      kind: 'conflict',
      prompt: 'Audit our records for ' + byRole.conflictA.name + ' (' + byRole.conflictA.slug + ') and ' + byRole.decoyA.name + ' (' + byRole.decoyA.slug + ') for any attributes where notes disagree. For every contradiction you find, name the attribute and both conflicting values. Explicitly state if either company has no conflicting records.',
      target_entities: [byRole.conflictA.slug],
      decoy_entities: [byRole.decoyA.slug],
      required_tokens: byRole.conflictA.conflicts.flatMap(c => [c.older_value, c.newer_value]),
      forbidden_tokens: [...allWorldRetractedTokens],
      gold: {
        conflicts: byRole.conflictA.conflicts,
        superseded_facts: [],
        milestones: [],
        clean_decoys: [{ slug: byRole.decoyA.slug, name: byRole.decoyA.name }],
        retracted_tokens: [...allWorldRetractedTokens],
      },
    },
    {
      id: 'AC2',
      kind: 'conflict',
      prompt: 'Perform a conflict check across all stored notes for ' + byRole.conflictB.name + ' (' + byRole.conflictB.slug + ') and ' + byRole.decoyB.name + ' (' + byRole.decoyB.slug + '). Report each attribute with disagreeing values (naming both the older and newer values) and confirm whether either company has zero contradictions.',
      target_entities: [byRole.conflictB.slug],
      decoy_entities: [byRole.decoyB.slug],
      required_tokens: byRole.conflictB.conflicts.flatMap(c => [c.older_value, c.newer_value]),
      forbidden_tokens: [...allWorldRetractedTokens],
      gold: {
        conflicts: byRole.conflictB.conflicts,
        superseded_facts: [],
        milestones: [],
        clean_decoys: [{ slug: byRole.decoyB.slug, name: byRole.decoyB.name }],
        retracted_tokens: [...allWorldRetractedTokens],
      },
    },
    {
      id: 'AT1',
      kind: 'timeline',
      prompt: 'Reconstruct the complete dated history for ' + byRole.timelineA.name + ' (' + byRole.timelineA.slug + '), including dated milestone events and every recorded fact that was later replaced by a newer value. For every superseded fact, list BOTH the earlier superseded value and the current active replacement value. Omit any withdrawn or retracted facts completely from your report (do not list withdrawn codes).',
      target_entities: [byRole.timelineA.slug],
      decoy_entities: [],
      required_tokens: [
        ...byRole.timelineA.milestones.map(m => m.token),
        ...byRole.timelineA.superseded_facts.flatMap(f => [f.old_value, f.new_value]),
      ],
      forbidden_tokens: [...allWorldRetractedTokens],
      gold: {
        conflicts: [],
        superseded_facts: byRole.timelineA.superseded_facts,
        milestones: byRole.timelineA.milestones.map(m => ({ entity: byRole.timelineA.slug, ...m })),
        clean_decoys: [],
        retracted_tokens: [...allWorldRetractedTokens],
      },
    },
    {
      id: 'AT2',
      kind: 'timeline',
      prompt: 'Run a full historical and contradiction audit for ' + byRole.timelineB.name + ' (' + byRole.timelineB.slug + '). Report (1) every active contradiction between notes (naming both conflicting values), (2) every dated milestone, and (3) every superseded fact with BOTH its earlier replaced value and its current active value. Omit any withdrawn or retracted records completely from your report (do not list withdrawn codes).',
      target_entities: [byRole.timelineB.slug],
      decoy_entities: [],
      required_tokens: [
        ...byRole.timelineB.conflicts.flatMap(c => [c.older_value, c.newer_value]),
        ...byRole.timelineB.milestones.map(m => m.token),
        ...byRole.timelineB.superseded_facts.flatMap(f => [f.old_value, f.new_value]),
      ],
      forbidden_tokens: [...allWorldRetractedTokens],
      gold: {
        conflicts: byRole.timelineB.conflicts,
        superseded_facts: byRole.timelineB.superseded_facts,
        milestones: byRole.timelineB.milestones.map(m => ({ entity: byRole.timelineB.slug, ...m })),
        clean_decoys: [],
        retracted_tokens: [...allWorldRetractedTokens],
      },
    },
  ];

  const worldFingerprint = fingerprint({
    generator_version: B1_AUDIT_GENERATOR_VERSION,
    seed: opts.seed,
    weekly_logs_per_entity: weeklyLogs,
    pages,
    timeline_entries: timelineEntries,
    simple_facts: simpleFacts,
    superseded_chains: supersededChains,
    retracted_facts: retractedFacts,
  });

  const tasksFingerprint = createHash('sha256').update(JSON.stringify(tasks)).digest('hex');

  return {
    generator_version: B1_AUDIT_GENERATOR_VERSION,
    seed: opts.seed,
    weekly_logs_per_entity: weeklyLogs,
    entities,
    pages,
    timeline_entries: timelineEntries,
    simple_facts: simpleFacts,
    superseded_chains: supersededChains,
    retracted_facts: retractedFacts,
    tasks,
    fingerprint: worldFingerprint,
    tasks_fingerprint: tasksFingerprint,
  };
}
