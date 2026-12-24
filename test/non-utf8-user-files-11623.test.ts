/**
 * #11623, outside brain pages: gbrain keeps its own block or lines in files the user writes (AGENTS.md, CLAUDE.md, Memory.md,
 * a shell start file, .gitignore) and rewrites day pages of the conversation archive. A file saved as Windows-1252 or Latin-1
 * keeps every byte: the writer says the file is not UTF-8 and leaves it, or adds its lines without reading the rest back.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commitPolicyFile } from '../src/core/access/policy-git.ts';
import { commitBrainFiles } from '../src/core/entities/identity-decisions.ts';
import { atomicWriteFileSync } from '../src/core/atomic-write.ts';
import { atomicWriteTextFile } from '../src/core/bootstrap/atomic-write.ts';
import { repairWritebackContract } from '../src/core/bootstrap/contract.ts';
import { installAmbientWritebackBlockAt, stripAmbientWritebackBlockAt } from '../src/core/bootstrap/instructions-block.ts';
import { ensureExcluded, patchManagedDurabilityBlock } from '../src/core/brain-repo-durability.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { brainFirstTargetAt, syncBrainFirst } from '../src/core/setup/brain-first.ts';
import { applyScaffold } from '../src/core/skillify/generator.ts';
import { atomicWrite } from '../src/core/skillopt/apply-edits.ts';
import { assertManifestRewritable } from '../src/core/skill-manifest.ts';
import { runHarvest } from '../src/core/skillpack/harvest.ts';
import { runMigrateFence } from '../src/core/skillpack/migrate-fence.ts';
import { runScrubLegacy } from '../src/core/skillpack/scrub-legacy.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { manageGitignore } from '../src/commands/sync/gitignore.ts';
import { runProfileExport } from '../src/commands/profile-export.ts';
import { writeBrainPage } from '../src/core/brain-writer.ts';
import { BOOTSTRAP_MARKER, stripBootstrapLines } from '../src/commands/autopilot/jobs.ts';
import { conversation, staticReader } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const LINE = 'Réponds en français, même au café.';
const latin1 = (text: string) => Buffer.from(text, 'latin1');
let dir: string, engine: PGLiteEngine, n = 0;
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-11623-files-')));
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); });
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { while (spies.length) spies.pop()!.mockRestore(); });
/** Runs `save` once, right before the first call of `fs[name]` on a path `at` accepts. */
function saveBefore(name: 'openSync' | 'readFileSync' | 'writeFileSync', at: (path: string) => boolean, save: () => void): void {
  const real = fs[name] as (...args: unknown[]) => unknown; let done = false;
  spies.push(spyOn(fs, name).mockImplementation(((...args: unknown[]) => { if (!done && at(String(args[0]))) { done = true; save(); } return real(...args); }) as never));
}
/** A new folder holding `files`, each saved as Latin-1. */
function folder(files: Record<string, string>): string {
  const root = join(dir, `w${++n}`);
  mkdirSync(root);
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), latin1(text)); }
  return root;
}
const bytes = (root: string, name: string) => readFileSync(join(root, name));
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('the atomic writers refuse text read from a file that is not UTF-8, and still replace it with text that keeps none of it', () => {
  const root = folder({ 'a.md': LINE });
  const path = join(root, 'a.md'), decoded = readFileSync(path, 'utf8');
  for (const write of [atomicWriteFileSync, atomicWriteTextFile, atomicWrite]) {
    expect(() => write(path, `${decoded}\nmore\n`)).toThrow('not UTF-8 text');
    expect(readFileSync(path).equals(latin1(LINE))).toBe(true);
    expect(readdirSync(root)).toEqual(['a.md']);
    write(path, 'new\n');
    expect(readFileSync(path, 'utf8')).toBe('new\n');
    write(path, 'a literal \uFFFD\n'); write(path, 'a literal \uFFFD stays\n');
    expect(readFileSync(path, 'utf8')).toBe('a literal \uFFFD stays\n');
    writeFileSync(path, latin1(LINE));
  }
  // The owner saves the file as UTF-8 while the text read before is staged: that save is kept too.
  const corrected = `${LINE}\nAdded by the owner.\n`;
  expect(() => atomicWriteFileSync(path, `${decoded}\nmore\n`, { afterStagingFlush: () => writeFileSync(path, corrected) })).toThrow('not UTF-8 text');
  expect(readFileSync(path, 'utf8')).toBe(corrected);
  expect(readdirSync(root)).toEqual(['a.md']);
});

const RESOLVER = `# Agents\n\n${LINE}\n\n<!-- gbrain:skillpack:begin -->\n\n<!-- gbrain:skillpack:manifest cumulative-slugs="demo" version="0.32.0" -->\n\n| Trigger | Skill |\n|---------|-------|\n| "demo" | \`skills/demo/SKILL.md\` |\n\n<!-- gbrain:skillpack:end -->\n`;
const SKILL = '---\nname: demo\ntriggers:\n  - "demo"\n---\n# demo\n';
const INSTRUCTIONS: Array<[string, string, Record<string, string>, (root: string) => unknown]> = [
  ['gbrain bootstrap contract --repair', 'AGENTS.md', { 'AGENTS.md': `# Rules\n\n${LINE}\n` }, root => repairWritebackContract(root)],
  ['the ambient write-back block', 'CLAUDE.md', { 'CLAUDE.md': `${LINE}\n` }, root => installAmbientWritebackBlockAt(join(root, 'CLAUDE.md'), 'Body')],
  ['gbrain skillpack migrate-fence', 'AGENTS.md', { 'AGENTS.md': RESOLVER, 'skills/demo/SKILL.md': SKILL }, root => runMigrateFence({ targetWorkspace: root })],
  ['gbrain skillpack scrub-legacy-fence-rows', 'AGENTS.md', { 'AGENTS.md': `${LINE}\n\n| "demo" | \`skills/demo/SKILL.md\` |\n`, 'skills/demo/SKILL.md': SKILL }, root => runScrubLegacy({ targetWorkspace: root })],
  ['gbrain skillify scaffold', 'AGENTS.md', { 'AGENTS.md': `${LINE}\n` }, root => applyScaffold({ files: [{ path: join(root, 'skills/new/SKILL.md'), kind: 'new', content: SKILL }], resolverFile: join(root, 'AGENTS.md'), resolverAppend: '\n| "new" | `skills/new/SKILL.md` |\n' })],
  ['the page writer', 'page.md', { 'page.md': `${LINE}\n` }, root => writeBrainPage(join(root, 'page.md'), `---\ntitle: Page\n---\n${readFileSync(join(root, 'page.md'), 'utf8')}`, { sourcePath: root })],
];
for (const [name, file, files, write] of INSTRUCTIONS) test(`${name} leaves a file that is not UTF-8 unchanged and says so; the same file in UTF-8 is written`, () => withEnv({ GBRAIN_HOME: join(dir, 'home') }, () => {
  const root = folder(files);
  const before = readdirSync(root, { recursive: true }).sort();
  expect(() => write(root)).toThrow('Save it as UTF-8');
  expect(bytes(root, file).equals(latin1(files[file]!))).toBe(true);
  expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
  writeFileSync(join(root, file), files[file]!);
  write(root);
  expect(bytes(root, file).toString()).not.toBe(files[file]);
  expect(bytes(root, file).toString()).toContain(LINE);
}));

test('removing the ambient write-back block keeps a file saved as Latin-1 since the block was added', () => {
  const root = folder({ 'CLAUDE.md': '' }), path = join(root, 'CLAUDE.md');
  writeFileSync(path, `${LINE}\n`);
  installAmbientWritebackBlockAt(path, 'Body');
  const resaved = latin1(readFileSync(path, 'utf8').replaceAll(/[^\x00-\xff]/g, '-'));
  writeFileSync(path, resaved);
  expect(() => stripAmbientWritebackBlockAt(path)).toThrow('not UTF-8 text');
  expect(readFileSync(path).equals(resaved)).toBe(true);
});

test('setup reports the instructions file it left alone', () => withEnv({ GBRAIN_HOME: join(dir, 'home') }, () => {
  const root = folder({ 'CLAUDE.md': `${LINE}\n` }), path = join(root, 'CLAUDE.md');
  const sync = () => syncBrainFirst({ target: brainFirstTargetAt('claude-code', path), access: { kind: 'mcp', server: 'gbrain' }, decision: { value: 'accepted', source: 'flag' }, writer: 'test', dryRun: false });
  expect(sync()).toMatchObject({ action: 'preserve', detail: expect.stringContaining('not UTF-8 text') });
  expect(readFileSync(path).equals(latin1(`${LINE}\n`))).toBe(true);
  writeFileSync(path, `${LINE}\n`);
  expect(sync().action).toBe('write');
}));

test('a brain repository keeps the bytes of its rules, .gitignore and exclude files', () => {
  const root = folder({ 'AGENTS.md': `${LINE}\n`, '.gitignore': '# été\nbuild/', 'gbrain.yml': 'storage:\n  db_only:\n    - media/\n' });
  git(root, 'init', '-q');
  expect(patchManagedDurabilityBlock(root, 'example', false)).toMatchObject({ status: 'needs_attention', detail: expect.stringContaining('not UTF-8 text') });
  expect(bytes(root, 'AGENTS.md').equals(latin1(`${LINE}\n`))).toBe(true);
  manageGitignore(root);
  expect(bytes(root, '.gitignore').equals(latin1('# été\nbuild/\n\n# Auto-managed by gbrain (db_only directories)\n/media/\n'))).toBe(true);
  writeFileSync(join(root, '.git/info/exclude'), latin1('# été'));
  ensureExcluded(root, '.githooks/post-commit');
  expect(bytes(root, '.git/info/exclude').equals(latin1('# été\n.githooks/post-commit\n'))).toBe(true);
});

test('removing autopilot keeps a shell start file that is not UTF-8', async () => {
  const start = 'hooks/bootstrap/ensure-services.sh', text = `# ${LINE}\n${BOOTSTRAP_MARKER}\nbash /opt/example/start.sh\n`;
  const root = folder({ [start]: text });
  spies.push(spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {}));
  const strip = () => withEnv({ OPENCLAW_HOME: root, HOME: root }, () => stripBootstrapLines('/opt/example/start.sh'));
  expect(await strip()).toEqual({ removed: 0, failed: 1 });
  expect(bytes(root, start).equals(latin1(text))).toBe(true);
  expect(readdirSync(dirname(join(root, start)))).toEqual(['ensure-services.sh']);
  writeFileSync(join(root, start), text);
  expect(await strip()).toEqual({ removed: 1, failed: 0 });
  expect(bytes(root, start).toString()).toBe(`# ${LINE}\n`);
});

test('skillpack commands check the file they add to before they copy or write anything', () => withEnv({ GBRAIN_HOME: join(dir, 'home') }, () => {
  const plugin = JSON.stringify({ name: 'Café', skills: [] }), log = `# Café\n\n${LINE}\n`;
  const host = folder({ 'skills/demo/SKILL.md': SKILL });
  const root = folder({ 'openclaw.plugin.json': plugin, 'CHANGELOG.md': log, 'skillpack.json': JSON.stringify({ api_version: 'gbrain-skillpack-v1', name: 'demo-pack', version: '9.9.9', description: 'Demo pack', author: 'example', license: 'MIT', homepage: 'https://example.com', gbrain_min_version: '0.36.0', skills: ['skills/demo'] }), 'skills/manifest.json': JSON.stringify({ name: 'Café', skills: [] }) });
  const before = readdirSync(root, { recursive: true }).sort();
  expect(() => runHarvest({ slug: 'demo', hostRepoRoot: host, gbrainRoot: root, noLint: true })).toThrow('not UTF-8 text');
  expect(() => assertManifestRewritable(join(root, 'skills'))).toThrow('not UTF-8 text');
  expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
  expect(bytes(root, 'openclaw.plugin.json').equals(latin1(plugin))).toBe(true);
  expect(runHarvest({ slug: 'demo', hostRepoRoot: host, gbrainRoot: (writeFileSync(join(root, 'openclaw.plugin.json'), plugin), root), noLint: true }).manifestUpdated).toBe(true);
}));

test('gbrain profile export --into keeps a Memory.md that is not UTF-8', async () => {
  const root = folder({ 'Memory.md': `# Mémoire\n\n- ${LINE}\n` }), path = join(root, 'Memory.md');
  const profile = { entity: { slug: 'memory/owner', basis: 'reserved_page' }, constraints: [], preferences: [], relationships: [], withheld: 0,
    facets: [{ fact_id: '1', source_id: 'default', facet: 'diet', claim: 'Eats vegetarian', provenance: 'told me', content_origin: 'user_said', valid_from: '2026-11-01T00:00:00.000Z', visibility: 'world', confidence: 1 }] };
  const run = () => runProfileExport(['--for', 'muse', '--into', path], (async () => ({ profile })) as never);
  spies.push(spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {}), spyOn(process.stdout, 'write').mockImplementation((() => true) as never));
  await expect(run()).rejects.toThrow('not UTF-8 text');
  expect(readFileSync(path).equals(latin1(`# Mémoire\n\n- ${LINE}\n`))).toBe(true);
  expect(readdirSync(root)).toEqual(['Memory.md']);
  writeFileSync(path, `# Mémoire\n\n- ${LINE}\n`);
  await run();
  expect(readFileSync(path, 'utf8')).toContain(LINE);
  expect(readFileSync(path, 'utf8')).toContain('Eats vegetarian');
});

test('gbrain profile export --into keeps a Memory.md saved in another encoding while it writes', async () => {
  const root = folder({}), path = join(root, 'Memory.md'), late = latin1('# M\u00e9moire\n');
  writeFileSync(path, '# M\uFFFDmoire\n');
  const profile = { entity: { slug: 'memory/owner', basis: 'reserved_page' }, constraints: [], preferences: [], relationships: [], withheld: 0, facets: [] };
  spies.push(spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {}));
  saveBefore('openSync', at => at.includes('.Memory.md.'), () => writeFileSync(path, late));
  await expect(runProfileExport(['--for', 'muse', '--into', path], (async () => ({ profile })) as never)).rejects.toThrow('not UTF-8 text');
  expect(readFileSync(path).equals(late)).toBe(true);
  expect(readdirSync(root)).toEqual(['Memory.md']);
});

test('a refused folder-rule commit puts the file back, unless the owner saved it while the commit ran', async () => {
  for (const saves of [false, true]) {
    const root = folder({ 'seed.md': 'seed\n', 'late.bin': '# été\n' }), policy = join(root, '.gbrain/access.yml');
    git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'seed');
    mkdirSync(dirname(policy)); writeFileSync(policy, '# mine\n');
    writeFileSync(join(root, '.git/hooks/pre-commit'), `#!/bin/sh\n${saves ? 'cp late.bin .gbrain/access.yml\n' : ''}exit 1\n`, { mode: 0o755 });
    await expect(commitPolicyFile(root, '.gbrain/access.yml', () => '# gbrain\n', 'rules')).rejects.toThrow();
    expect({ saves, kept: readFileSync(policy).equals(saves ? latin1('# été\n') : Buffer.from('# mine\n')) }).toEqual({ saves, kept: true });
  }
});

test('gbrain dedupe changes no file when one of them is saved while the edit is prepared, written or refused', async () => {
  for (const saved of ['prepared', 'written', 'read', 'refused'] as const) {
    const root = folder({ 'late.bin': `${LINE}\n` }), late = bytes(root, 'late.bin'), save = () => writeFileSync(join(root, 'b.md'), late);
    git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid');
    writeFileSync(join(root, 'a.md'), 'one\n'); writeFileSync(join(root, 'b.md'), 'two\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'seed');
    if (saved === 'written') saveBefore('openSync', at => at === join(root, 'a.md'), save);
    let reads = 0;
    if (saved === 'read') saveBefore('readFileSync', at => at === join(root, 'b.md') && ++reads === 2, save);   // between the last two reads before it would be replaced
    if (saved === 'refused') writeFileSync(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\ncp late.bin b.md\nexit 1\n', { mode: 0o755 });
    const merge = commitBrainFiles(root, [], 'merge', async () => { if (saved === 'prepared') save(); return [{ path: 'a.md', text: 'merged\n', was: 'one\n' }, { path: 'b.md', text: 'gone\n', was: 'two\n' }]; });
    const code = await merge.then(() => 'committed', error => error.code as string);
    expect({ saved, conflict: code === 'revision_conflict', kept: bytes(root, 'b.md').equals(late), a: bytes(root, 'a.md').toString() }).toEqual({ saved, conflict: saved !== 'refused', kept: true, a: 'one\n' });
    expect(git(root, 'show', 'HEAD:b.md')).toBe('two');
    while (spies.length) spies.pop()!.mockRestore();
  }
});

test('the conversation archive keeps a day page that is not UTF-8, names it, writes the other days, and catches up once it is', async () => {
  const root = folder({}); git(root, 'init', '-q');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('conversations','conversations',$1,'{}')", [root]);
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC'); await setArchiveEnabled(engine, true);
  const archive = (more: Array<['user', string, string]>) => withEnv({ GBRAIN_HOME: join(dir, 'home') }, () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-11-08', to: '2026-11-09', now: new Date('2026-11-12T00:00:00Z'),
    readers: [staticReader('codex', [conversation('codex', 'codex-example-1', [['user', '2026-11-08T08:00:00.000Z', 'plan the garden'], ['user', '2026-11-09T09:00:00.000Z', 'and the beans?'], ...more])])],
    commitPaths: async () => {}, syncSource: async () => {} }));
  expect((await archive([])).errors).toEqual([]);
  const pages = (readdirSync(root, { recursive: true }) as string[]).filter(p => p.endsWith('.md')).sort();
  const [first, second] = ['2026-11-08', '2026-11-09'].map(day => join(root, pages.find(p => p.includes('codex') && p.includes(day))!));
  const index = join(root, pages.find(p => !p.includes('codex') && p.includes('2026-11-08'))!), indexed = readFileSync(index, 'utf8');
  const edited = latin1(`${readFileSync(first!, 'latin1')}\n${LINE}\n`);
  writeFileSync(first!, edited);
  const more: Array<['user', string, string]> = [['user', '2026-11-08T10:00:00.000Z', 'plant the peas'], ['user', '2026-11-09T10:00:00.000Z', 'water the beans']];
  const held = await archive(more);
  expect(readFileSync(first!).equals(edited)).toBe(true);
  expect(readFileSync(index, 'utf8')).toBe(indexed);   // it still counts the messages the kept page holds
  expect(JSON.stringify(held)).toContain('file_not_utf8');
  expect(readFileSync(second!, 'utf8')).toContain('water the beans');
  writeFileSync(first!, edited.toString('latin1'));
  // One day's page is saved in another encoding while the day before it in the run, the newer one, is written.
  const late = Buffer.concat([readFileSync(first!), latin1(`\n${LINE}\n`)]);
  saveBefore('writeFileSync', at => at === second, () => fs.appendFileSync(first!, latin1(`\n${LINE}\n`)));
  more.push(['user', '2026-11-08T11:00:00.000Z', 'mulch the beds'], ['user', '2026-11-09T11:00:00.000Z', 'pick the plums']);
  expect(JSON.stringify(await archive(more))).toContain('file_not_utf8');
  expect(readFileSync(first!).equals(late)).toBe(true);
  expect(readFileSync(second!, 'utf8')).toContain('pick the plums');
  writeFileSync(first!, Buffer.concat([late.subarray(0, late.length - LINE.length - 1), Buffer.from(`${LINE}\n`)]));
  expect(JSON.stringify(await archive(more))).not.toContain('file_not_utf8');
  expect(readFileSync(first!, 'utf8')).toContain('plant the peas');
  expect(readFileSync(index, 'utf8')).not.toBe(indexed);
}, 120_000);

test('the conversation archive keeps a later page of a long day saved while the first one is written', async () => {
  const root = folder({}); git(root, 'init', '-q');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('long-days','long-days',$1,'{}')", [root]);
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC'); await engine.setConfig('pages.max_bytes', '8192'); await setArchiveEnabled(engine, true);
  await engine.setConfig('transcripts.archive.source', 'long-days');
  try {
    const turns = Array.from({ length: 24 }, (_, i) => ['user', `2026-10-08T08:${String(i).padStart(2, '0')}:00.000Z`, `row ${i} `.repeat(100)] as ['user', string, string]);
    const archive = () => withEnv({ GBRAIN_HOME: join(dir, 'home') }, () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-08', to: '2026-10-08', now: new Date('2026-10-12T00:00:00Z'),
      readers: [staticReader('codex', [conversation('codex', 'codex-long-example', turns)])], commitPaths: async () => {}, syncSource: async () => {} }));
    expect((await archive()).errors).toEqual([]);
    const pages = (readdirSync(root, { recursive: true }) as string[]).filter(p => p.includes('codex') && p.endsWith('.md')).sort((a, b) => a.length - b.length || a.localeCompare(b)).map(p => join(root, p));
    expect(pages.length).toBeGreaterThan(1);
    const before = pages.map(path => readFileSync(path)), late = Buffer.concat([before[1]!, latin1(`\n${LINE}\n`)]);
    turns.unshift(['user', '2026-10-08T07:00:00.000Z', 'plan the garden']);
    for (const [at, path] of [['writeFileSync', pages[0]], ['readFileSync', pages[1]]] as const) {   // while the first page is written, and right before the second one is
      saveBefore(at, p => p === path, () => fs.appendFileSync(pages[1]!, latin1(`\n${LINE}\n`)));
      expect(JSON.stringify(await archive())).toContain('file_not_utf8');
      while (spies.length) spies.pop()!.mockRestore();
      expect({ at, kept: readFileSync(pages[1]!).equals(late), first: readFileSync(pages[0]!).equals(before[0]!) }).toEqual({ at, kept: true, first: true });
      writeFileSync(pages[1]!, before[1]!);
    }
    expect(JSON.stringify(await archive())).not.toContain('file_not_utf8');
    expect(readFileSync(pages[0]!).includes('plan the garden')).toBe(true);
  } finally { await engine.unsetConfig('pages.max_bytes'); }
}, 120_000);
