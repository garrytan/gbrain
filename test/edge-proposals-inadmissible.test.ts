/**
 * #7074: works_at proposals made before #6953 (0.60.312.0) changed the admission rule.
 *
 * Protects: `gbrain edge-proposals list --inadmissible` lists exactly the pending works_at proposals the current
 * admission would not make (a subject that is not person-like; a target that is a person, a non-employer type, or an
 * untyped page under a non-employer directory), never an admissible one, another link type or a closed proposal;
 * `reject --inadmissible` changes nothing without `--yes` and with it rejects exactly that set.
 * Fails when: the listing ignores the flag, lists an admissible pair, or the bulk reject touches another proposal.
 * Seams: none (the command's own entry point); the proposals an older release wrote are inserted directly.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEdgeProposals } from '../src/commands/edge-proposals.ts';

let engine: PGLiteEngine;
const id: Record<string, number> = {};

async function page(slug: string, type: string) {
  await engine.putPage(slug, { type, title: slug.split('/').pop()!, compiled_truth: `${slug} page.`, frontmatter: {} }, { sourceId: 'default' });
  const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [slug]);
  id[slug] = Number(row!.id);
}

async function propose(from: string, a: string, b: string, linkType = 'works_at', status = 'proposed'): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO link_edge_proposals (source_id, from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash, status)
    VALUES ('default', $1, $2, $3, $4, $5, $6) RETURNING id`, [id[from], id[a], id[b], linkType, `${from}|${a}|${b}|${linkType}|${status}`, status]);
  return Number(row!.id);
}

async function cli(args: string[]): Promise<unknown> {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); });
  try { await runEdgeProposals(engine, [...args, '--json']); } finally { spy.mockRestore(); }
  return JSON.parse(lines.join('\n'));
}

const proposals: Record<string, number> = {};
const statusOf = async (pid: number) => (await engine.executeRaw<{ status: string }>(`SELECT status FROM link_edge_proposals WHERE id = $1`, [pid]))[0]!.status;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await page('people/alice-example', 'person');
  await page('people/bob-example', 'person');
  await page('companies/acme-example', 'company');
  await page('companies/globex-example', 'company');
  await page('meetings/2026-01-05-standup', 'meeting');
  await page('notes/ideas', '');
  proposals.admissible = await propose('people/alice-example', 'companies/acme-example', 'companies/globex-example');
  proposals.personTarget = await propose('people/alice-example', 'companies/acme-example', 'people/bob-example');
  proposals.meetingTarget = await propose('people/alice-example', 'meetings/2026-01-05-standup', 'companies/globex-example');
  proposals.untypedNote = await propose('people/alice-example', 'companies/acme-example', 'notes/ideas', 'works_at', 'undated_unresolved');
  proposals.companySubject = await propose('companies/acme-example', 'companies/globex-example', 'people/bob-example');
  proposals.otherType = await propose('people/alice-example', 'companies/acme-example', 'people/bob-example', 'invested_in');
  proposals.closed = await propose('people/alice-example', 'companies/acme-example', 'people/bob-example', 'works_at', 'rejected');
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

describe('edge-proposals --inadmissible (#7074)', () => {
  test('list shows only pending works_at proposals the current admission would not make', async () => {
    const listed = await cli(['list', '--inadmissible']) as Array<{ id: number }>;
    expect(listed.map(r => r.id).sort((x, y) => x - y)).toEqual(
      [proposals.personTarget, proposals.meetingTarget, proposals.untypedNote, proposals.companySubject].sort((x, y) => x - y));
  });

  test('reject --inadmissible needs --yes, then rejects exactly that set', async () => {
    expect(await cli(['reject', '--inadmissible'])).toMatchObject({ would_reject: expect.any(Array) });
    expect(await statusOf(proposals.personTarget)).toBe('proposed');
    const done = await cli(['reject', '--inadmissible', '--yes']) as { rejected: number[] };
    expect([...done.rejected].sort((x, y) => x - y)).toEqual(
      [proposals.personTarget, proposals.meetingTarget, proposals.untypedNote, proposals.companySubject].sort((x, y) => x - y));
    expect(await statusOf(proposals.admissible)).toBe('proposed');
    expect(await statusOf(proposals.otherType)).toBe('proposed');
    expect(await statusOf(proposals.untypedNote)).toBe('rejected');
    expect(await cli(['list', '--inadmissible'])).toEqual([]);
  });
});
