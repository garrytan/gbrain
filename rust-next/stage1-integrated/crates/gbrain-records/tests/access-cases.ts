/**
 * Access cases for the Rust store, answered by the shipped code: random brains in PGLite, changed step by step, and after each
 * step every caller's readable pages and page versions as `remoteCallerAccess` and `privatePagesFilterForCaller` decide them.
 * Pages that a `derived_from` names keep that name here; tests/access.rs covers the rest by itself. Run it at the root:
 *   bun rust-next/stage1-integrated/crates/gbrain-records/tests/access-cases.ts <brains> <steps> <seed> <out.json>
 */
import { writeFileSync } from 'node:fs';
import { PGLiteEngine } from '../../../../../src/core/pglite-engine.ts';
import { remoteCallerAccess, boundIdentity } from '../../../../../src/core/access/caller.ts';
import { attestedCallerAccess } from '../../../../../src/core/access/actor.ts';
import { recordRenameAlias } from '../../../../../src/core/page-state/rename-alias.ts';
import { folderRulesAllow, matchingRuleIds, type FolderRule } from '../../../../../src/core/access/folder-rules.ts';
import { normalizeReaders } from '../../../../../src/core/access/principals.ts';
import { __resetPrivateVisibilityCacheForTests, callerReadersAllowedSql, currentCallerAccess, privacyForCaller, privatePagesFilterForCaller, privateSnapshotFilterFragment, withCallerAccess } from '../../../../../src/core/search/private-visibility.ts';

const [brains, steps, seed, out] = [Number(process.argv[2]), Number(process.argv[3]), Number(process.argv[4]), process.argv[5]!];
let state = seed >>> 0;
const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const below = (n: number) => Math.floor(next() * n);
const pick = <T>(a: readonly T[]): T => a[below(a.length)]!;
const chance = (p: number) => next() < p;

const MEMBERS = ['alice', 'bob', 'carol', 'owner', 'room'];
const GROUPS = ['g1', 'g2'];
const SOURCES = ['s', 'mail'];
const FOLDERS = ['team/', 'team/deep/', 'hr/', 'memory/members/', ''];
const READERS: unknown[] = ['alice', ['alice'], ['bob', 'group:g1'], ['group:g2'], ['Owner'], ['owner', 'alice'], ['member:carol'], [' bob '], ['room'], [], '', null, 7, ['alice', 'not valid'], ['alice', 3], 'group:', { member: 'alice' }, ['ALICE', 'alice'], '\tbob', ['group:G1']];
const PREFIXES = ['team/', 'team/deep/', 'hr/', 'team', 'hr', 'team/a', 'team/deep/b', 'a', 'memory/members/', 'memory/members/alice', 'te', 'team/d'];
const RULE_READERS = [['member:alice'], ['member:bob'], ['group:g1'], ['group:g2', 'member:owner'], ['member:owner'], ['member:alice', 'member:owner', 'member:bob'], ['member:room', 'member:owner'], []];

const engine = new PGLiteEngine();
await engine.connect({});
await engine.initSchema();
const sql = <T = Record<string, unknown>>(q: string, p: unknown[] = []) => engine.executeRaw<T>(q, p);

interface P { key: number; id: number; source: string; slug: string; type: string; frontmatter: Record<string, unknown>; deleted: boolean }
const cases: unknown[] = [];
let answers = 0, visible = 0;

for (let b = 0; b < brains; b++) {
  await sql(`TRUNCATE pages, links, page_versions, slug_aliases, slug_rename_history, derivation_inputs, access_rules, access_pending_coverage, access_policy_state, access_policy_revisions, access_group_members, access_groups, access_members, access_tokens, owner_only_marks CASCADE`);
  await sql(`DELETE FROM sources WHERE id <> 'default'`);
  await sql(`DELETE FROM config WHERE key LIKE 'access.%' OR key IN ('search.remote_private_pages', 'visibility.honor_aliases')`);
  await sql(`INSERT INTO config (key, value) VALUES ('mcp.stdio_may_act_for', '*') ON CONFLICT (key) DO UPDATE SET value = '*'`);
  for (const s of SOURCES) { await sql('INSERT INTO sources (id, name) VALUES ($1, $1)', [s]); await sql('INSERT INTO access_policy_state (source_id) VALUES ($1)', [s]); }
  for (const g of GROUPS) await sql('INSERT INTO access_groups (id) VALUES ($1)', [g]);
  const pages: P[] = [];
  const members = new Map<string, { groups: string[]; disabled: boolean; labelled_only: boolean; audience: boolean }>();
  const rules = new Map<string, { source: string; rule: FolderRule }>();
  const ops: unknown[] = [];
  let keys = 0;

  const slugOf = () => { const f = pick(FOLDERS); return f === 'memory/members/' ? f + pick(MEMBERS) : f + pick(['a', 'b', 'c', 'd']); };
  const anySlug = () => { const p = pages.length ? pick(pages) : null; return chance(0.85) && p ? p.slug : slugOf(); };
  const origins = new Set<string>(), left = new Set<string>(), aliases: Array<{ p: P; name: string }> = [];
  const origin = () => { let s = anySlug(); while (left.has(s)) s = anySlug(); origins.add(s); return s; };
  const takesAnOrigin = (p: P | null, name: string) => origins.has(name) && aliases.some(a => a.p !== p && a.name === name);
  const frontmatter = (type: string) => {
    const f: Record<string, unknown> = {};
    if (chance(0.3)) f.readable_by = pick(READERS);
    if (chance(0.45)) f.visibility = pick(['private', 'world', 'world', 'Private', 'world', '', null, 'world']);
    if (chance(0.1)) f.access = pick(['private', ' Restricted\n', 'personal', 'CONFIDENTIAL', 3, '\u00a0private\u3000', 'public']);
    if (chance(0.07)) f.confidentiality = pick(['secret', 'none', 'private', 'Confidential ']);
    if (chance(0.05)) f.pinned_question = pick([true, null, 'x']);
    if (chance(0.2)) f.derived_from = pick([origin(), [origin(), origin() + '.md'], [], [origin()], null, 7, 'missing/page']);
    if (type === 'atom' && chance(0.9)) f.source_slug = anySlug();
    if (type === 'concept' && chance(0.7)) f.synthesized_by = pick(['cycle', 'cycle', null]);
    if (type === 'event') { if (chance(0.85)) f.captured_via = pick(['life-chronicle:meeting', 'life-chronicle:', 'manual']); if (chance(0.9)) f.event = pick([{ depth: anySlug() }, { depth: anySlug() }, { depth: anySlug() }, {}, 'x']); }
    if (type === 'note' && chance(0.1)) f.source_slug = anySlug();
    return f;
  };
  const restamp = () => sql('UPDATE pages SET folder_rule_ids = NULL');
  const linksOf = async (p: P, fixed?: string[]) => {
    const to = fixed ? pages.filter(x => fixed.includes(x.slug)) : p.type === 'concept' || p.type === 'question' ? pages.filter(x => x !== p && !x.deleted && x.source === p.source && chance(0.18)).slice(0, 3) : [];
    await sql(`DELETE FROM links WHERE from_page_id = $1`, [p.id]);
    for (const t of to) await sql(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context) VALUES ($1, $2, 'synthesized_from', 'concept-provenance', '')`, [p.id, t.id]);
    return to.map(t => t.slug);
  };
  const put = async (fixed?: { source: string; slug: string; type: string; frontmatter: Record<string, unknown>; inputs?: string[] }) => {
    const source = fixed?.source ?? (chance(0.85) ? 's' : 'mail'), slug = fixed?.slug ?? slugOf();
    if (pages.some(p => p.source === source && p.slug === slug && p.deleted) || takesAnOrigin(null, slug)) return null;
    const type = fixed?.type ?? pick(['note', 'note', 'note', 'meeting', 'atom', 'atom', 'concept', 'question', 'event', 'event']);
    const fm = fixed?.frontmatter ?? frontmatter(type);
    let p = pages.find(x => x.source === source && x.slug === slug);
    if (p) {
      await sql(`INSERT INTO page_versions (page_id, compiled_truth, frontmatter, type) SELECT id, '', frontmatter, type FROM pages WHERE id = $1`, [p.id]);
      p.type = type; p.frontmatter = fm;
      await sql('UPDATE pages SET type = $2, frontmatter = $3::text::jsonb WHERE id = $1', [p.id, type, JSON.stringify(fm)]);
    } else {
      const [row] = await sql<{ id: number }>(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ($1, $2, $3, 't', '', '', $4::text::jsonb) RETURNING id`, [source, slug, type, JSON.stringify(fm)]);
      p = { key: keys++, id: row!.id, source, slug, type, frontmatter: fm, deleted: false };
      pages.push(p);
    }
    return { op: 'put', key: p.key, source, slug, type, frontmatter: fm, inputs: await linksOf(p, fixed?.inputs) };
  };
  const member = async (id: string) => {
    const m = members.get(id)!;
    await sql(`INSERT INTO access_members (id, kind, labelled_only, disabled_at) VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)
      ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, labelled_only = EXCLUDED.labelled_only, disabled_at = EXCLUDED.disabled_at`, [id, m.audience ? 'audience' : 'person', m.labelled_only, m.disabled]);
    await sql('DELETE FROM access_group_members WHERE member_id = $1', [id]);
    for (const g of m.groups) await sql('INSERT INTO access_group_members (group_id, member_id) VALUES ($1, $2)', [g, id]);
    return { op: 'member', id, ...m, groups: [...m.groups] };
  };
  const config = new Map<string, string>();
  const setting = async (key: string, value: string | null) => {
    if (value === null) { config.delete(key); await sql('DELETE FROM config WHERE key = $1', [key]); } else { config.set(key, value); await sql('INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2', [key, value]); }
    return { op: 'settings', owner: config.get('access.owner_member') ?? '', owner_reads_restricted: config.has('access.owner_reads_restricted'), members_read_lineage: config.has('access.members_read_lineage'), private_pages_open: config.has('search.remote_private_pages'), ignore_aliases: config.has('visibility.honor_aliases') };
  };
  const sources = new Map(SOURCES.map(s => [s, { owner_only: false, closed: [] as string[] }]));
  const source = async (id: string) => {
    const s = sources.get(id)!;
    await sql(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || jsonb_build_object('owner_only', $2::boolean) WHERE id = $1`, [id, s.owner_only]);
    await sql('DELETE FROM access_pending_coverage WHERE source_id = $1', [id]);
    for (const c of s.closed) await sql(`INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ($1, $2, 'pending')`, [id, c]);
    return { op: 'source', id, owner_only: s.owner_only, closed: [...s.closed] };
  };

  const rule = async (s: string, prefix: string, id: string, readable_by: string[], raw: boolean) => {
    await sql('DELETE FROM access_rules WHERE source_id = $1 AND rule_id = $2', [s, id]);
    await sql('INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ($1, $2, $3, $4::text[], 1, $5)', [s, id, prefix, readable_by, !raw]);
    await restamp();
    rules.set(`${s}:${id}`, { source: s, rule: { id, prefix, readable_by: [...readable_by], ...(raw ? { covers_derived: false as const } : {}) } });
    return { op: 'rule', source: s, id, prefix, readable_by, raw_only: raw };
  };
  const rename = async (p: P, to: string) => {
    const from = p.slug;
    if (origins.has(from) || aliases.some(a => a.p === p && origins.has(a.name)) || takesAnOrigin(p, to)) return null;
    left.add(from);
    await sql('UPDATE pages SET slug = $2 WHERE id = $1', [p.id, to]);
    await recordRenameAlias(engine, p.source, from, to);
    p.slug = to;
    return { op: 'rename', key: p.key, source: p.source, from, to };
  };
  const step = async (): Promise<unknown> => {
    const live = pages.filter(p => !p.deleted);
    const p = live.length ? pick(live) : null;
    switch (below(17)) {
      case 0: case 1: return put();
      case 2: case 3: return p ? put({ source: p.source, slug: p.slug, type: chance(0.8) ? p.type : pick(['note', 'atom', 'concept', 'event']), frontmatter: chance(0.5) ? {} : frontmatter(p.type) }) : put();
      case 4: case 5: {
        if (!p) return null;
        const fresh = frontmatter(p.type);
        const keysNow = [...new Set([...Object.keys(p.frontmatter), ...Object.keys(fresh)])];
        const k = pick(keysNow.length ? keysNow : ['readable_by']);
        // The Rust change removes a field given as null, so null itself is only written by `put`.
        const v = fresh[k] ?? null;
        const fm = { ...p.frontmatter };
        if (v === null) delete fm[k]; else fm[k] = v;
        p.frontmatter = fm;
        await sql('UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1', [p.id, JSON.stringify(fm)]);
        return { op: 'fields', key: p.key, source: p.source, slug: p.slug, fields: { [k]: v } };
      }
      case 6: case 7: {
        if (!p) return null;
        const to = slugOf();
        if (pages.some(x => x.source === p.source && x.slug === to)) return null;
        return rename(p, to);
      }
      case 8: if (!p) return null; await sql('UPDATE pages SET deleted_at = now() WHERE id = $1', [p.id]); p.deleted = true; return { op: 'delete', key: p.key, source: p.source, slug: p.slug };
      case 9: { const d = pages.filter(x => x.deleted); if (!d.length) return null; const x = pick(d); await sql('UPDATE pages SET deleted_at = NULL WHERE id = $1', [x.id]); x.deleted = false; return { op: 'restore', key: x.key }; }
      case 10: case 11: return rule(chance(0.85) ? 's' : 'mail', pick(PREFIXES), pick(['r1', 'r2', 'r3', 'r4']), pick(RULE_READERS), chance(0.3));
      case 12: { if (!rules.size) return null; const k = pick([...rules.keys()]), r = rules.get(k)!; rules.delete(k); await sql('DELETE FROM access_rules WHERE source_id = $1 AND rule_id = $2', [r.source, r.rule.id]); await restamp(); return { op: 'drop_rule', source: r.source, id: r.rule.id }; }
      case 13: {
        const id = pick(MEMBERS), m = members.get(id)!;
        switch (below(4)) {
          case 0: case 1: { const g = pick(GROUPS); m.groups = m.groups.includes(g) ? m.groups.filter(x => x !== g) : [...m.groups, g]; break; }
          case 2: m.disabled = !m.disabled && chance(0.6); break;
          default: if (id === 'owner') return null; m.labelled_only = !m.labelled_only;
        }
        return member(id);
      }
      case 14: {
        const k = pick(['access.owner_member', 'access.owner_reads_restricted', 'access.members_read_lineage', 'access.members_read_lineage', 'search.remote_private_pages', 'visibility.honor_aliases']);
        return setting(k, config.has(k) ? null : k === 'access.owner_member' ? 'owner' : k === 'visibility.honor_aliases' ? 'false' : '1');
      }
      case 15: { const id = pick(SOURCES), s = sources.get(id)!; if (chance(0.5)) s.owner_only = !s.owner_only && id === 'mail'; else s.closed = s.closed.length ? [] : [pick(['team/', '', 'hr/', 'team/a', 'team', 'a'])]; return source(id); }
      default: {
        if (!p) return null;
        const alias = slugOf();
        const [taken] = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2 UNION ALL SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2 UNION ALL SELECT 1 FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2) x`, [p.source, alias]);
        if (taken!.n) return null;
        await sql(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'frontmatter_slug_line')`, [p.source, alias, p.slug]);
        aliases.push({ p, name: alias });
        return { op: 'alias', key: p.key, source: p.source, slug: p.slug, alias };
      }
    }
  };

  const callers = [
    { name: 'unbound' }, ...MEMBERS.map(member => ({ name: member, member })), { name: 'alice writing', member: 'alice', writing: true }, { name: 'owner writing', member: 'owner', writing: true },
    { name: 'bob with private s', member: 'bob', private_sources: ['s'] }, { name: 'owner for owner', member: 'owner', acting_for: ['member:owner'] }, { name: 'owner for bob', member: 'owner', acting_for: ['member:bob'] },
    { name: 'room for alice and bob', member: 'room', acting_for: ['member:alice', 'member:bob'] }, { name: 'for bob', acting_for: ['member:bob'], private_sources: ['s'] }, { name: 'for g1', acting_for: ['group:g1'] },
    { name: 'for alice and a guest', acting_for: ['guest', 'member:alice'] }, { name: 'for g1 and owner', member: 'owner', acting_for: ['group:g1', 'member:owner'] }, { name: 'for a guest', acting_for: ['guest'], private_sources: ['s'] },
    { name: 'attested alice', acting_for: ['member:alice'], attested: true }, { name: 'attested owner', acting_for: ['member:owner'], attested: true },
  ] as Array<{ name: string; member?: string; writing?: boolean; private_sources?: string[]; acting_for?: string[]; attested?: boolean }>;

  const ask = async () => {
    __resetPrivateVisibilityCacheForTests();
    const all: Record<string, { pages: number[]; versions: number[] } | null> = {};
    for (const c of callers) {
      // serve --http refuses a credential whose member is disabled (access_member_disabled), and an audience that names one (on_behalf_of_unknown_member).
      const gone = (id?: string) => !!id && members.get(id)?.disabled === true;
      if (gone(c.member) || c.acting_for?.some(p => p.startsWith('member:') && gone(p.slice(7)))) { all[c.name] = null; continue; }
      const access = c.attested
        ? await attestedCallerAccess(engine, { system: 'qm', external_id: 'x', member: c.acting_for![0]!.slice(7) } as never, await boundIdentity(engine, undefined, 'stdio', c.acting_for![0]!.slice(7)))
        : await remoteCallerAccess(engine, undefined, c.private_sources, 'stdio', (c.acting_for ?? null) as never, c.member, !c.writing);
      const [rows, versions] = await withCallerAccess(access, async () => [
        await sql<{ id: number }>(`SELECT p.id FROM pages p WHERE p.deleted_at IS NULL AND ${privatePagesFilterForCaller('p')}`),
        await sql<{ id: number }>(`SELECT pv.id FROM page_versions pv JOIN pages p ON p.id = pv.page_id WHERE p.deleted_at IS NULL AND ${privatePagesFilterForCaller('p')} AND ${callerReadersAllowedSql('pv', 'snapshot')} AND ${privacyForCaller('p', privateSnapshotFilterFragment('pv'))}${currentCallerAccess().hidePrivate ? " AND NOT COALESCE(pv.frontmatter ? 'pinned_question', false)" : ''}`),
      ] as const);
      const order = versionOrder;
      all[c.name] = { pages: rows.map(r => pages.find(p => p.id === r.id)!.key).sort((a, z) => a - z), versions: versions.map(v => order.get(v.id)!).sort((a, z) => a - z) };
      answers += pages.length; visible += rows.length;
    }
    return all;
  };
  let versionOrder = new Map<number, number>();

  // The row twins of the folder part and of the readers part have to agree with the SQL too.
  const twins = async () => {
    for (const p of pages) {
      const [row] = await sql<{ r: string[] | null; f: string[] | null }>('SELECT page_readers AS r, folder_rule_ids AS f FROM pages WHERE id = $1', [p.id]);
      const mine = [...rules.values()].filter(r => r.source === p.source).map(r => r.rule);
      const same = JSON.stringify(row!.r) === JSON.stringify(normalizeReaders(p.frontmatter)) && JSON.stringify(row!.f?.map(x => x.split(':')[1])) === JSON.stringify(matchingRuleIds(p.slug, mine) ?? undefined);
      if (!same) throw new Error(`the shipped twins disagree: ${JSON.stringify({ p, row })}`);
      folderRulesAllow(p.slug, mine, ['member:alice']);
    }
  };

  const record = async (op: unknown) => {
    versionOrder = new Map((await sql<{ id: number }>('SELECT id FROM page_versions ORDER BY id')).map((r, i) => [r.id, i]));
    ops.push({ ...(op as object), readable: await ask() });
  };
  for (const id of MEMBERS) { members.set(id, { groups: GROUPS.filter(() => chance(0.4)), disabled: false, labelled_only: false, audience: id === 'room' }); ops.push(await member(id)); }
  if (chance(0.8)) ops.push(await setting('access.owner_member', 'owner'));
  for (let i = 0; i < 10; i++) { const op = await put(); if (op) ops.push(op); }
  // What random changes rarely line up: a rule over a page two steps from the one it closes, a page made from one that
  // turns private, and what an attested caller may read of pages made from its own.
  const world = { visibility: 'world' }, note = (slug: string, frontmatter: Record<string, unknown>) => ({ source: 's', slug, type: 'note', frontmatter });
  if (b === 0) for (const change of [
    () => put(note('hr/x', world)), () => put({ source: 's', slug: 'x-atom', type: 'atom', frontmatter: { ...world, source_slug: 'hr/x' } }),
    () => put({ source: 's', slug: 'x-concept', type: 'concept', frontmatter: { ...world, synthesized_by: 'cycle' }, inputs: ['x-atom'] }),
    () => rule('s', 'hr/', 'r9', ['member:bob'], false), () => rule('s', 'hr/', 'r9', ['member:alice'], false),
    () => put(note('x-origin', world)), () => put(note('x-derived', { derived_from: 'x-origin' })), () => put(note('x-origin', { visibility: 'private' })), () => put(note('x-origin', world)),
    () => put(note('x-mine', { readable_by: ['alice'] })), () => put({ source: 's', slug: 'x-mine-atom', type: 'atom', frontmatter: { ...world, source_slug: 'x-mine' } }),
    () => setting('access.members_read_lineage', '1'), () => setting('access.members_read_lineage', null),
    () => put({ source: 's', slug: 'x-event', type: 'event', frontmatter: { ...world, captured_via: 'life-chronicle:meeting', event: { depth: 'x-derived' } } }),
    () => put(note('x-origin', { visibility: 'private' })),
  ]) await record(await change());
  while (ops.length < steps) { const op = await step(); if (op) await record(op); }
  await twins();
  cases.push({ callers, ops });
  if (b % 10 === 9) console.error(`${b + 1} brains`);
}
writeFileSync(out, JSON.stringify({ from: `garrytan/gbrain ${process.env.COMMIT ?? ''}`, seed, brains: cases }));
console.log(`${cases.length} brains, ${answers} answers about a page and a caller, ${visible} readable`);
await engine.disconnect();
