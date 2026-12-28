/**
 * MEMORY_VERBS v1 — conformance runner core (E2).
 *
 * Executes the embedded fixture set (conformance-fixtures.ts) against any MCP
 * endpoint via a minimal client surface (list_tools + call_tool only) and
 * returns a pass/fail table. Transport-agnostic: the CLI wraps it with stdio
 * spawn / HTTP transports; the negative self-test [F3] feeds it a mutated
 * in-process double.
 *
 * Validation is deliberately NON-STRICT on extra fields — the contract is
 * additive-forever, so unknown fields are always legal. A certifier that
 * rejected additions would break the versioning policy it certifies.
 */

import { randomUUID } from 'node:crypto';
import { isPersistenceIpcMutation } from '../persistence/ipc.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, stripFactsFence } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END, stripTakesFence } from '../takes-fence.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { RESPONSE_SCHEMAS, ERROR_SCHEMA, MEMORY_VERBS_VERSION, type VerbName } from '../verbs.ts';
import { CONFORMANCE_CASES, type ConformanceCase } from './conformance-fixtures.ts';

export interface ConformanceClient {
  listTools(): Promise<Array<{ name: string; description?: string; annotations?: unknown }>>;
  callTool(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }>;
}

export interface CaseResult {
  name: string;
  verb: string;
  status: 'pass' | 'fail' | 'skip';
  detail: string;
}

export interface ConformanceReport {
  protocol_version: number;
  results: CaseResult[];
  passed: number;
  failed: number;
  skipped: number;
  ok: boolean;
  cleanup: { page: 'deleted' | 'not_seeded' | 'seed_pending' | 'pending' | 'skipped' | 'failed'; facts_forgotten: number; detail: string };
}

/**
 * Minimal JSON-Schema-subset validator: type (incl. union arrays + integer),
 * required, properties (NON-strict), enum, const, items. Returns violations
 * as "path: problem" strings.
 */
export function validateAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = '$',
): string[] {
  const out: string[] = [];
  const t = schema.type as string | string[] | undefined;
  if (t !== undefined) {
    const types = Array.isArray(t) ? t : [t];
    if (!types.some(ty => matchesType(value, ty))) {
      out.push(`${path}: expected ${types.join('|')}, got ${describe(value)}`);
      return out; // structural mismatch — deeper checks are noise
    }
  }
  if (schema.const !== undefined && value !== schema.const) {
    out.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(schema.enum) && value !== null && !schema.enum.includes(value)) {
    out.push(`${path}: ${JSON.stringify(value)} not in enum [${(schema.enum as unknown[]).join(', ')}]`);
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const req of (schema.required as string[] | undefined) ?? []) {
      if (!(req in obj)) out.push(`${path}.${req}: required field missing`);
    }
    const props = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [k, sub] of Object.entries(props)) {
      if (k in obj && obj[k] !== undefined) out.push(...validateAgainstSchema(obj[k], sub, `${path}.${k}`));
    }
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, i) =>
      out.push(...validateAgainstSchema(item, schema.items as Record<string, unknown>, `${path}[${i}]`)),
    );
  }
  return out;
}

function matchesType(v: unknown, t: string): boolean {
  switch (t) {
    case 'string': return typeof v === 'string';
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'number': return typeof v === 'number';
    case 'boolean': return typeof v === 'boolean';
    case 'array': return Array.isArray(v);
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
    case 'null': return v === null;
    default: return false;
  }
}

function describe(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function substitute(value: unknown, marker: string, ids: Map<string, string>): unknown {
  if (typeof value === 'string') {
    let s = value.replaceAll('{{marker}}', marker);
    s = s.replace(/\{\{id:([a-z0-9_-]+)\}\}/gi, (_, key) => ids.get(key) ?? `MISSING-ID-${key}`);
    return s;
  }
  if (Array.isArray(value)) return value.map(v => substitute(v, marker, ids));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, substitute(v, marker, ids)]));
  }
  return value;
}

function runChecks(body: unknown, checks: NonNullable<ConformanceCase['expect']>): string[] {
  const problems: string[] = [];
  for (const c of checks) {
    const v = getPath(body, c.path);
    if ('equals' in c) {
      if (v !== c.equals) problems.push(`${c.path}: expected ${JSON.stringify(c.equals)}, got ${JSON.stringify(v)}`);
    } else if ('oneOf' in c) {
      if (!c.oneOf.includes(v)) problems.push(`${c.path}: ${JSON.stringify(v)} not in ${JSON.stringify(c.oneOf)}`);
    } else if ('type' in c) {
      if (!matchesType(v, c.type)) problems.push(`${c.path}: expected ${c.type}, got ${describe(v)}`);
    } else if ('gte' in c) {
      if (typeof v !== 'number' || v < c.gte) problems.push(`${c.path}: expected >= ${c.gte}, got ${JSON.stringify(v)}`);
    } else if ('lte' in c) {
      if (typeof v !== 'number' || v > c.lte) problems.push(`${c.path}: expected <= ${c.lte}, got ${JSON.stringify(v)}`);
    } else if ('nonEmptyString' in c) {
      if (typeof v !== 'string' || !v.trim()) problems.push(`${c.path}: expected non-empty string`);
    } else if ('absentOrNotContains' in c) {
      const json = v === undefined ? '' : JSON.stringify(v);
      if (json.includes(c.absentOrNotContains)) problems.push(`${c.path}: must not contain "${c.absentOrNotContains}"`);
    }
  }
  return problems;
}

export async function runConformance(
  client: ConformanceClient,
  opts: { marker?: string; synthesize?: boolean } = {},
): Promise<ConformanceReport> {
  const marker = opts.marker ?? `run-${randomUUID()}`;
  const ids = new Map<string, string>();
  const results: CaseResult[] = [];

  // Seed the conformance entity PAGE when the target exposes put_page (full
  // surface). entity() resolves pages; verbs-only targets with no seeding
  // path skip the entity-hit cases honestly (requiresSeededEntity).
  const seedSlug = `people/conformance-${marker}`;
  const seedTitle = `Conformance ${marker}`;
  const seedBody = `# Conformance ${marker}\n\nSynthetic entity for a MEMORY_VERBS conformance run.\n`;
  let seededEntity = false;
  let seedPendingId: string | undefined;
  let lastRevision: string | undefined;
  const createdFacts = new Map<string, { private: boolean; onSeed: boolean }>();
  try {
    const seed = await client.callTool('put_page', {
      request_id: randomUUID(),
      slug: seedSlug,
      content: `---\ntitle: ${seedTitle}\ntype: person\n---\n\n${seedBody}`,
    });
    const result = JSON.parse(seed.text) as { state?: string; status?: string; revision?: string; request_id?: string };
    if (!seed.isError && result.status === 'pending') {
      seedPendingId = typeof result.request_id === 'string' ? result.request_id : 'deferred';
    } else {
      seededEntity = !seed.isError && (result.state === undefined || result.state === 'committed');
      if (seededEntity && typeof result.revision === 'string') lastRevision = result.revision;
    }
  } catch {
    seededEntity = false;
  }

  // List-level checks first: the CORE five verbs are advertised, synthesize is
  // marked expensive (description prefix is the load-bearing channel).
  // v0.45.7: context_pack/delta are ADDITIVE — a v1 endpoint that predates them
  // must still certify (the versioning policy this runner enforces), so their
  // absence is a 'skip', never a 'fail'. When advertised, they are exercised
  // like any other verb.
  const CORE_VERBS: VerbName[] = ['recall', 'remember', 'entity', 'synthesize', 'forget'];
  const advertised = new Set<string>();
  try {
    const tools = await client.listTools();
    const byName = new Map(tools.map(t => [t.name, t]));
    for (const name of byName.keys()) advertised.add(name);
    for (const verb of Object.keys(RESPONSE_SCHEMAS) as VerbName[]) {
      const required = CORE_VERBS.includes(verb);
      results.push(
        byName.has(verb)
          ? { name: `tools/list advertises ${verb}`, verb, status: 'pass', detail: '' }
          : required
            ? { name: `tools/list advertises ${verb}`, verb, status: 'fail', detail: 'not advertised' }
            : { name: `tools/list advertises ${verb}`, verb, status: 'skip', detail: 'optional additive verb (v0.45.7) not advertised by this endpoint' },
      );
    }
    const synth = byName.get('synthesize');
    const marked = !!synth?.description?.startsWith('[EXPENSIVE');
    results.push({
      name: 'synthesize is marked expensive ([EXPENSIVE prefix)',
      verb: 'synthesize',
      status: marked ? 'pass' : 'fail',
      detail: marked ? '' : `description starts: "${synth?.description?.slice(0, 40) ?? '(missing)'}..."`,
    });
  } catch (e) {
    results.push({
      name: 'tools/list',
      verb: '-',
      status: 'fail',
      detail: e instanceof Error ? e.message : String(e),
    });
  }

  for (const c of CONFORMANCE_CASES) {
    if (c.requiresSynthesizeFlag && !opts.synthesize) {
      results.push({ name: c.name, verb: c.verb, status: 'skip', detail: 'costs money — pass --synthesize' });
      continue;
    }
    // v0.45.7: cases for additive verbs run only where the verb is advertised.
    if (!CORE_VERBS.includes(c.verb as VerbName) && advertised.size > 0 && !advertised.has(c.verb)) {
      results.push({ name: c.name, verb: c.verb, status: 'skip', detail: 'optional additive verb not advertised by this endpoint' });
      continue;
    }
    if (c.requiresSeededEntity && !seededEntity) {
      results.push({ name: c.name, verb: c.verb, status: 'skip', detail: 'entity seed is unavailable or has not committed' });
      continue;
    }
    const params = substitute(c.params, marker, ids) as Record<string, unknown>;
    let res: { isError?: boolean; text: string };
    try {
      res = await client.callTool(c.verb, { ...params, ...(isPersistenceIpcMutation(c.verb) && params.request_id === undefined ? { request_id: randomUUID() } : {}) });
    } catch (e) {
      results.push({ name: c.name, verb: c.verb, status: 'fail', detail: `transport: ${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    let body: unknown;
    try {
      body = JSON.parse(res.text);
    } catch {
      results.push({ name: c.name, verb: c.verb, status: 'fail', detail: `response not JSON: ${res.text.slice(0, 120)}` });
      continue;
    }

    const problems: string[] = [];

    if (c.verb === 'synthesize' && c.requiresSynthesizeFlag) {
      // Accept either a schema-valid answer (key configured) or a clean
      // `unavailable` protocol error (no key). Anything else fails.
      if (res.isError) {
        const err = body as { error?: string; suggestion?: string };
        if (err.error !== 'unavailable') problems.push(`expected unavailable, got error=${err.error}`);
        if (!err.suggestion?.trim()) problems.push('error.suggestion empty');
        problems.push(...validateAgainstSchema(body, ERROR_SCHEMA, '$err'));
      } else {
        problems.push(...validateAgainstSchema(body, RESPONSE_SCHEMAS.synthesize));
      }
    } else if (c.expectErrorCode) {
      if (!res.isError) {
        problems.push(`expected error ${c.expectErrorCode}, got success`);
      } else {
        const err = body as { error?: string; suggestion?: string; protocol_version?: number };
        if (err.error !== c.expectErrorCode) problems.push(`expected error=${c.expectErrorCode}, got ${err.error}`);
        if (c.expectSuggestion && !err.suggestion?.trim()) problems.push('error.suggestion empty (F-D mandate)');
      }
    } else {
      if (res.isError) {
        problems.push(`unexpected error: ${res.text.slice(0, 160)}`);
      } else {
        if (c.validateSchema) problems.push(...validateAgainstSchema(body, RESPONSE_SCHEMAS[c.verb]));
        if (c.expect) problems.push(...runChecks(body, c.expect));
        if (c.saveAs) {
          const v = getPath(body, c.saveAs.path);
          if (typeof v === 'string') ids.set(c.saveAs.key, v);
          else problems.push(`saveAs ${c.saveAs.path}: expected string id, got ${describe(v)}`);
        }
        if (c.verb === 'remember' && body && typeof body === 'object') {
          const rec = body as { id?: unknown; status?: unknown; revision?: unknown; entity_slug?: unknown; page?: unknown };
          const onSeed = params.entity === seedSlug || rec.entity_slug === seedSlug || rec.page === seedSlug;
          if (typeof rec.id === 'string' && (rec.status === 'inserted' || rec.status === 'superseded')) {
            createdFacts.set(rec.id, { private: params.visibility === 'private', onSeed });
          }
          if (onSeed && typeof rec.revision === 'string') lastRevision = rec.revision;
        } else if (c.verb === 'forget' && body && typeof body === 'object') {
          const rec = body as { revision?: unknown; entity_slug?: unknown; page?: unknown };
          const targetId = typeof params.id === 'string' ? params.id : typeof params.fact_id === 'string' ? params.fact_id : undefined;
          const entry = targetId ? createdFacts.get(targetId) : undefined;
          const onSeed = rec.entity_slug === seedSlug || rec.page === seedSlug || entry?.onSeed === true;
          if (onSeed && typeof rec.revision === 'string') lastRevision = rec.revision;
          if (targetId) createdFacts.delete(targetId);
        }
      }
    }

    results.push(
      problems.length === 0
        ? { name: c.name, verb: c.verb, status: 'pass', detail: '' }
        : { name: c.name, verb: c.verb, status: 'fail', detail: problems.join('; ') },
    );
  }

  const cleanup = await cleanUpRun(client, seedSlug, marker, seedTitle, seedBody, createdFacts, seededEntity, seedPendingId, lastRevision);

  const passed = results.filter(r => r.status === 'pass').length;
  const failed = results.filter(r => r.status === 'fail').length;
  const skipped = results.filter(r => r.status === 'skip').length;
  return { protocol_version: MEMORY_VERBS_VERSION, results, passed, failed, skipped, ok: failed === 0, cleanup };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch (e) {
    return e instanceof Error ? null : null;
  }
}

function unwrapQuotedText(text: string): string {
  if (!text.startsWith('[quoted ')) return text;
  const open = text.indexOf('\n```text\n');
  if (open < 0 || !text.endsWith('\n```')) return text;
  return text.slice(open + 9, -4);
}

function seedMatchesRun(snapshot: Record<string, unknown>, marker: string, seedTitle: string, seedBody: string): boolean {
  if (typeof snapshot.title === 'string' && unwrapQuotedText(snapshot.title).trim() !== seedTitle) return false;
  if (typeof snapshot.timeline === 'string' && unwrapQuotedText(snapshot.timeline).trim() !== '') return false;
  const rawBody = snapshot['compiled_truth'];
  if (typeof rawBody !== 'string') return false;
  const body = unwrapQuotedText(rawBody);
  const takes = locateOutsideCode(body, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
  if (takes.beginIdx !== -1) return false;
  const facts = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  if (facts.beginIdx !== -1 && facts.endIdx !== -1) {
    const inner = body.slice(facts.beginIdx + FACTS_FENCE_BEGIN.length, facts.endIdx);
    for (const line of inner.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('|')) continue;
      if (/^\|\s*(?:#|-+)\s*\|/.test(trimmed)) continue;
      if (!trimmed.includes(`conformance ${marker}`)) return false;
    }
  }
  const prose = stripTakesFence(stripFactsFence(body)).replace(/\n*## Facts[ \t]*\n*$/, '').trim();
  return prose === seedBody.trim();
}

async function cleanUpRun(
  client: ConformanceClient,
  slug: string,
  marker: string,
  seedTitle: string,
  seedBody: string,
  createdFacts: Map<string, { private: boolean; onSeed: boolean }>,
  seededEntity: boolean,
  seedPendingId: string | undefined,
  trackedRevision: string | undefined,
): Promise<ConformanceReport['cleanup']> {
  let page: ConformanceReport['cleanup']['page'] = 'not_seeded';
  const notes: string[] = [];
  if (!seededEntity && seedPendingId) {
    page = 'seed_pending';
    notes.push(`seed put_page pending for ${slug} (${seedPendingId})`);
  } else if (seededEntity) {
    let deleteRevision = trackedRevision;
    let blockedByConcurrentEdit = false;
    try {
      const got = await client.callTool('get_page', { slug });
      if (!got.isError) {
        const snap = parseJsonObject(got.text);
        if (!snap || !seedMatchesRun(snap, marker, seedTitle, seedBody)) {
          blockedByConcurrentEdit = true;
          page = 'failed';
          notes.push('seed page content modified outside conformance run; skipped delete_page');
        } else if (typeof snap.revision === 'string') {
          if (trackedRevision && snap.revision !== trackedRevision) {
            blockedByConcurrentEdit = true;
            page = 'failed';
            notes.push('seed page revision changed outside conformance run; skipped delete_page');
          } else {
            deleteRevision = snap.revision;
          }
        }
      }
    } catch (e) {
      notes.push(`get_page check: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!blockedByConcurrentEdit) {
      if (!deleteRevision) {
        page = 'skipped';
        notes.push('no tracked revision; skipped delete_page');
      } else {
        try {
          const res = await client.callTool('delete_page', {
            request_id: randomUUID(),
            slug,
            expected_revision: deleteRevision,
          });
          if (res.isError) {
            page = 'failed';
            notes.push(res.text.slice(0, 160));
          } else {
            const parsed = parseJsonObject(res.text);
            if (parsed?.status === 'pending') {
              page = 'pending';
              notes.push(typeof parsed.request_id === 'string' ? `delete_page pending (${parsed.request_id})` : 'delete_page pending');
            } else {
              page = 'deleted';
            }
          }
        } catch (e) {
          page = 'failed';
          notes.push(e instanceof Error ? e.message : String(e));
        }
      }
    }
  }

  let factsForgotten = 0;
  for (const [id, meta] of createdFacts) {
    try {
      const res = await client.callTool('forget', {
        id,
        reason: 'conformance cleanup',
        ...(isPersistenceIpcMutation('forget') ? { request_id: randomUUID() } : {}),
      });
      if (!res.isError) {
        const parsed = parseJsonObject(res.text);
        if (parsed?.status === 'pending') {
          notes.push(typeof parsed.request_id === 'string' ? `forget #${id} pending (${parsed.request_id})` : `forget #${id} pending`);
        } else {
          factsForgotten++;
        }
      } else if (!meta.private) {
        notes.push(`forget #${id}: ${res.text.slice(0, 120)}`);
      }
    } catch (e) {
      if (!meta.private) notes.push(`forget #${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { page, facts_forgotten: factsForgotten, detail: notes.join('; ') };
}
