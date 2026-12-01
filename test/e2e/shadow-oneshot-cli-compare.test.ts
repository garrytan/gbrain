/**
 * One-shot CLI writes on a real Postgres primary with the shadow on at write rate 1 (lane-owner ruling EMBER-swapgap-plan-doit:1828-PST).
 * 1. Protects: a `gbrain put`, `gbrain link` and `gbrain unlink` process, each opening the brain for one write and exiting, gets its write
 *    compared: the put of a page with no links (its in-transaction links step writes nothing), a lone link add (an unconditional single-row upsert),
 *    and an unlink made right after the process starts. A put whose links step writes a link to another page is in_transaction_other_write: the
 *    replay runs the page write alone, so that link would not be compared (EMBER-swapgap-links:2105-PST). A repeat link add is nothing_to_compare,
 *    and the CLI prints the same output, exits the same way and leaves the same rows with the shadow on as with it off.
 * 2. Regression it catches: the put's `replaceDerivedLinks` booked as a later write (in_transaction_later_write), the root addLink booked
 *    capture_unowned because it returns no count, and the unlink booked capture_unbounded because the capture reader's first tick ran before the
 *    primary connected and the next one came 250 ms later, after the process had already written. Red on 927179577e: each test below fails there.
 * 3. Existing coverage: test/e2e/shadow-write-compare.test.ts runs `gbrain serve` (a long-lived process) and checks only that no sample is lost;
 *    test/e2e/shadow-pg-capture.test.ts drives the wrapper in process. None runs a short CLI process per write and reads its verdict.
 * 4. No production seam: it uses only the CLI and the status JSON, on two fresh databases (shadow on, shadow off). The connect hook alone is
 *    tested in test/e2e/shadow-capture-connect.test.ts and test/shadow-connect-hook.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import { hasDatabase } from './helpers.ts';

const ROOT = join(import.meta.dir, '..', '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(ADDON);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) {
  throw new Error(`the Rust addon is required here (GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_REQUIRE_RUST_ADDON is 1) but ${ADDON} does not exist; run bun run rust:build`);
}
if (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' && !hasDatabase()) {
  throw new Error('GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but no test database is set; set DATABASE_URL (and GBRAIN_TEST_ALLOW_DATABASE_URL=1)');
}

type Counts = Record<string, number>;
interface Tally { comparable: number; unexplained_difference: number; uncomparable_by_reason: Counts }
interface Brain { home: string; env: Record<string, string>; database: string; url: string }
interface Run { rc: number | null; stdout: string; delta: Tally }

const page = (title: string, body: string): string => `---\ntitle: ${title}\n---\n# ${title}\n\n${body}\n`;
const minus = (a: Counts = {}, b: Counts = {}): Counts => {
  const out: Counts = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = (a[k] ?? 0) - (b[k] ?? 0); if (d) out[k] = d; }
  return out;
};
/** The settled verdicts one command added, by outcome and reason. */
const diff = (after: Tally, before: Tally): Tally => ({
  comparable: after.comparable - before.comparable,
  unexplained_difference: after.unexplained_difference - before.unexplained_difference,
  uncomparable_by_reason: minus(after.uncomparable_by_reason, before.uncomparable_by_reason),
});
/** Output that differs run to run (ids, revisions, times), replaced so two runs can be compared. */
const stable = (text: string): string => text
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>');

const describeIf = hasDatabase() && HAVE_ADDON ? describe : describe.skip;

describeIf('one-shot CLI writes are compared on Postgres', () => {
  const brains: Brain[] = [];
  let admin: ReturnType<typeof postgres> | undefined;
  let on: Brain;
  let off: Brain;
  let dir = '';

  const cli = (b: Brain, args: string[], input?: string) => spawnSync('bun', ['--no-env-file', CLI, ...args], { cwd: ROOT, env: b.env, encoding: 'utf8', timeout: 120_000, input });
  const status = (): Record<string, any> => {
    const r = cli(on, ['engine', 'shadow', 'status', '--json']);
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout);
  };
  const tally = (): Tally => {
    const w = (status().write_comparisons ?? {}) as Partial<Tally>;
    return { comparable: w.comparable ?? 0, unexplained_difference: w.unexplained_difference ?? 0, uncomparable_by_reason: w.uncomparable_by_reason ?? {} };
  };
  /** Waits (bounded) until the shadow child of the last command has settled every sample it owed. */
  const settled = async (): Promise<void> => {
    const until = Date.now() + 60_000;
    const owed = () => readdirSync(dir).filter((f) => f.startsWith('write-owed.') || f.startsWith('write-pending.'));
    while (Date.now() < until) {
      if (!owed().length && !(status().write_comparisons?.in_flight ?? []).length) return;
      await Bun.sleep(200);
    }
    throw new Error(`the shadow child did not settle within 60 s: ${owed().join(', ')}`);
  };
  /** One command on both brains: the shadow-on run's verdicts and output, and the shadow-off run's output beside it. */
  const both = async (args: string[], input?: string): Promise<{ run: Run; control: { rc: number | null; stdout: string } }> => {
    const before = tally();
    const r = cli(on, args, input);
    await settled();
    const run = { rc: r.status, stdout: r.stdout, delta: diff(tally(), before) };
    const c = cli(off, args, input);
    return { run, control: { rc: c.status, stdout: c.stdout } };
  };

  const fresh = async (tag: string): Promise<Brain> => {
    const base = process.env.DATABASE_URL!;
    const database = `gbrain_test_oneshot_${tag}_${randomUUID().replace(/-/g, '')}`;
    await admin!.unsafe(`CREATE DATABASE ${database}`);
    const u = new URL(base); u.pathname = `/${database}`;
    const home = mkdtempSync(join(tmpdir(), `gbrain-oneshot-${tag}-`));
    const env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_RUST_ENGINE_ADDON: ADDON });
    const b = { home, env, database, url: u.toString() };
    brains.push(b);
    const init = cli(b, ['init', '--url', b.url, '--no-embedding', '--non-interactive', '--db-only']);
    expect(init.status).toBe(0);
    return b;
  };

  beforeAll(async () => {
    const base = process.env.DATABASE_URL!;
    assertSafeE2eDatabaseUrl(base);
    admin = postgres(base, { max: 1, prepare: false });
    on = await fresh('on');
    off = await fresh('off');
    expect(cli(on, ['engine', 'shadow', 'seed']).status).toBe(0);
    const plan = cli(on, ['engine', 'shadow', 'start', '--plan', '--write-sample-rate', '1']);
    const hash = /plan_hash:?\s+(\S+)/.exec(plan.stdout + plan.stderr)?.[1];
    expect(hash).toBeTruthy();
    expect(cli(on, ['engine', 'shadow', 'start', '--yes', '--expect', hash!, '--write-sample-rate', '1']).status).toBe(0);
    dir = String(status().directory);
  }, 300_000);

  afterAll(async () => {
    if (on?.home) cli(on, ['engine', 'shadow', 'stop', '--delete']);
    for (const b of brains) {
      await admin?.unsafe(`DROP DATABASE IF EXISTS ${b.database} WITH (FORCE)`).catch(() => undefined);
      rmSync(b.home, { recursive: true, force: true });
    }
    await admin?.end();
  }, 120_000);

  /** Pages and links as a reader sees them, without the ids, revisions and times that differ between two brains. */
  const rows = async (b: Brain): Promise<unknown> => {
    const sql = postgres(b.url, { max: 1, prepare: false, onnotice: () => undefined });
    try {
      const pages = await sql.unsafe(`SELECT source_id, slug, type, title, compiled_truth, timeline, frontmatter::text AS frontmatter, deleted_at IS NULL AS live FROM pages ORDER BY source_id, slug`);
      const links = await sql.unsafe(`SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.context, l.link_source, o.slug AS origin_slug, l.origin_field
        FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id LEFT JOIN pages o ON o.id = l.origin_page_id
        ORDER BY 1, 2, 3, 5, 6`);
      return { pages: [...pages], links: [...links] };
    } finally { await sql.end({ timeout: 5 }); }
  };
  const steps: Array<{ name: string; args: string[]; input?: string; comparable: number; reasons: Counts }> = [
    { name: 'a new page with no links', args: ['put', 'notes/b'], input: page('Target B', 'Plain page.'), comparable: 1, reasons: {} },
    // Each of these rewrites the link to notes/b (new or with a new context): a link to another page the replay does not make, so uncomparable, never a quiet pass.
    { name: 'a new page with [[links]]', args: ['put', 'notes/a'], input: page('Page A', 'See [[notes/b]] and [[notes/missing]].'), comparable: 0, reasons: { in_transaction_other_write: 1 } },
    { name: 'an update that changes its links', args: ['put', 'notes/a', '--force'], input: page('Page A', 'Now see [[notes/b]] only.'), comparable: 0, reasons: { in_transaction_other_write: 1 } },
    // A [[link]] to the page itself: the links step writes no self-link (test/e2e/shadow-pg-capture.test.ts covers a self-link one does write).
    { name: 'an update whose [[link]] names the page itself', args: ['put', 'notes/a', '--force'], input: page('Page A', 'See [[notes/b]] and [[notes/a]].'), comparable: 0, reasons: { in_transaction_other_write: 1 } },
    { name: 'an update that drops the link to itself', args: ['put', 'notes/a', '--force'], input: page('Page A', 'See [[notes/b]].'), comparable: 0, reasons: { in_transaction_other_write: 1 } },
    { name: 'gbrain link', args: ['link', 'notes/b', 'notes/a'], comparable: 1, reasons: {} },
    // The repeat rewrites the same row on both sides (an upsert): nothing differs before and after, so there is nothing to compare.
    { name: 'the same gbrain link again', args: ['link', 'notes/b', 'notes/a'], comparable: 0, reasons: { nothing_to_compare: 1 } },
    { name: 'gbrain unlink', args: ['unlink', 'notes/b', 'notes/a'], comparable: 1, reasons: {} },
    { name: 'gbrain unlink of a link that is not there', args: ['unlink', 'notes/b', 'notes/missing2'], comparable: 0, reasons: { zero_effect: 1 } },
  ];

  test('each one-shot write gets the verdict it should, and prints, exits and writes as with the shadow off', async () => {
    const got: unknown[] = []; const want: unknown[] = [];
    for (const step of steps) {
      const { run, control } = await both(step.args, step.input);
      got.push({ name: step.name, rc: run.rc, output: stable(run.stdout), comparable: run.delta.comparable, unexplained_difference: run.delta.unexplained_difference, reasons: run.delta.uncomparable_by_reason });
      want.push({ name: step.name, rc: control.rc, output: stable(control.stdout), comparable: step.comparable, unexplained_difference: 0, reasons: step.reasons });
    }
    expect(got).toEqual(want);
    expect(steps.map((s, i) => [s.name, (got[i] as { rc: number }).rc])).toEqual(steps.map((s) => [s.name, 0]));
    expect(await rows(on)).toEqual(await rows(off));
  }, 600_000);
});
