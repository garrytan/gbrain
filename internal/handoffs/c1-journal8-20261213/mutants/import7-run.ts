// Scratch: 7-page MCP import on a fresh `gbrain init --rust` brain and a fresh db-only PGLite brain (control).
// Not committed. Usage: bun /var/tmp/h8/import7/run.ts <outdir>
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '/code/wt-c1-journal/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '/code/wt-c1-journal/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';

const ROOT = '/code/wt-c1-journal';
const CLI = join(ROOT, 'src/cli.ts');
const ADDON = '/var/tmp/addons/gbrain_engine.11542af2.node';
const OUT = process.argv[2]!;
const POLL_MS = Number(process.env.POLL_SECS ?? 150) * 1000;
mkdirSync(OUT, { recursive: true });
const SHAPES: Record<string, string[]> = { rust: ['--rust'], dbOnly: ['--pglite', '--db-only'] };

const page = (type: string, title: string, body: string) => `---\ntype: ${type}\ntitle: ${title}\n---\n\n${body}\n`;
const PAGES: Array<[string, string]> = [
  ['people/alice-example', page('person', 'Alice Example', 'Alice runs product at [[companies/acme-example]].')],
  ['people/charlie-example', page('person', 'Charlie Example', 'Charlie is an engineer.')],
  ['companies/acme-example', page('company', 'Acme Example', 'Acme makes widgets.')],
  ['notes/meeting-one', page('note', 'Meeting one', 'Met [[people/alice-example]] about [[companies/acme-example]].')],
  ['notes/meeting-two', page('note', 'Meeting two', 'Met [[people/charlie-example]] and [[people/dana-missing]].')],
  ['notes/project-plan', page('note', 'Project plan', 'Owners: [[people/alice-example]], [[people/charlie-example]]. Client: [[companies/acme-example]].')],
  ['notes/follow-up', page('note', 'Follow up', 'See [[notes/meeting-one]] and [[notes/project-plan]].')],
];

const env = (home: string): Record<string, string> => ({
  PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), LANG: 'C.UTF-8', TZ: 'UTC',
  GBRAIN_RUST_ENGINE_ADDON: ADDON, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1',
});

async function cli(home: string, args: string[]) {
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: env(home), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { args, code, out, err };
}

const parse = (res: unknown) => {
  const r = res as { isError?: boolean; content?: Array<{ text?: string }> };
  const text = r.content?.[0]?.text ?? '';
  try { return { isError: r.isError === true, body: JSON.parse(text) }; } catch { return { isError: r.isError === true, body: text }; }
};

const summary: Record<string, unknown> = {};
for (const shape of Object.keys(SHAPES)) {
  const home = mkdtempSync(join('/var/tmp', `gbrain-import7-${shape}-`));
  mkdirSync(join(home, 'tmp'));
  const init = await cli(home, ['init', ...SHAPES[shape]!, '--no-embedding', '--non-interactive', '--json']);
  writeFileSync(join(OUT, `${shape}-init.json`), JSON.stringify(init, null, 1));
  const errLog: string[] = [];
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', CLI, 'serve'], cwd: home, env: env(home), stderr: 'pipe' });
  transport.stderr?.on('data', (d: Buffer) => errLog.push(d.toString()));
  const client = new Client({ name: 'import7', version: '1' });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => parse(await client.callTool({ name, arguments: args }));
  const puts: Record<string, unknown> = {};
  const requestIds: Record<string, string> = {};
  for (const [slug, content] of PAGES) {
    const res = await call('put_page', { slug, content });
    puts[slug] = res;
    const b = res.body as Record<string, unknown>;
    const rid = (b?.request_id ?? (b?.receipt as Record<string, unknown> | undefined)?.request_id) as string | undefined;
    if (rid) requestIds[slug] = rid;
  }
  const started = Date.now();
  let receipts: Record<string, unknown> = {};
  let links: Record<string, unknown> = {};
  let settledAt: number | null = null;
  const timeline: Array<Record<string, unknown>> = [];
  while (Date.now() - started < POLL_MS) {
    receipts = {};
    for (const [slug, rid] of Object.entries(requestIds)) receipts[slug] = (await call('get_write_request', { request_id: rid })).body;
    links = {};
    for (const [slug] of PAGES) links[slug] = (await call('get_links', { slug })).body;
    const effects = Object.fromEntries(Object.entries(receipts).map(([s, r]) => [s, JSON.stringify((r as Record<string, unknown>)?.effects ?? null)]));
    timeline.push({ t: Math.round((Date.now() - started) / 1000), states: Object.fromEntries(Object.entries(receipts).map(([s, r]) => [s, (r as Record<string, unknown>)?.state])), effects });
    const allFinal = Object.values(receipts).every(r => {
      const effs = (r as { effects?: Array<{ state?: string }> })?.effects;
      return Array.isArray(effs) && effs.every(e => ['committed', 'failed', 'skipped', 'cancelled', 'parked'].includes(String(e.state)));
    });
    if (allFinal && settledAt === null) settledAt = Math.round((Date.now() - started) / 1000); if (allFinal && !process.env.NOBREAK) break;
    await Bun.sleep(3000);
  }
  const backlinks: Record<string, unknown> = {};
  for (const slug of ['people/alice-example', 'people/charlie-example', 'companies/acme-example', 'notes/meeting-one', 'notes/project-plan']) backlinks[slug] = (await call('get_backlinks', { slug })).body;
  await client.close();
  const embedStale = await cli(home, ['embed', '--stale', '--dry-run', '--json']);
  const writerStatus = await cli(home, ['sources', 'writer', 'status', '--json']);
  const retryDry = await cli(home, ['sources', 'writer', 'retry-effects', '--dry-run', '--json']);
  const result = { shape, home, settledAt, polledSecs: Math.round((Date.now() - started) / 1000), requestIds, puts, receipts, links, backlinks, timeline, embedStale, writerStatus, retryDry };
  writeFileSync(join(OUT, `${shape}.json`), JSON.stringify(result, null, 1));
  writeFileSync(join(OUT, `${shape}-serve-stderr.log`), errLog.join(''));
  summary[shape] = { settledAt, init: init.code, puts: Object.keys(requestIds).length };
}
writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary));
