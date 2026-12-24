/**
 * `gbrain forget <id> --purge` takes the claim out of the page's file too, also when the claim is a take as well or has a
 * line break in it (#13472). Synthetic data, both engines.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { gitResidualCommits } from '../src/core/facts/purge-verify.ts';
import { FACTS_FENCE_BEGIN as FB, FACTS_FENCE_END as FE } from '../src/core/facts-fence.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { TAKES_FENCE_BEGIN as TB, TAKES_FENCE_END as TE } from '../src/core/takes-fence.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { testWaitMs } from './helpers/wait-for.ts';

const slug = 'people/alice-example';
const RESERVED = '| 2 | ~~(removed)~~ | take | world | 0.0 |  | removed |';
const facts = (claim: string) => `## Facts

${FB}
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Alice works at Acme | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |
| 2 | ${claim} | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |
${FE}`;
const takes = (claim: string) => `## Takes

${TB}
| # | claim | kind | who | weight | since | source |
|---|---|---|---|---|---|---|
| 1 | Acme will grow | bet | world | 0.7 | 2026-01 | memo |
| 2 | ${claim} | take | world | 0.5 | 2026-01 | memo |
${TE}`;
const page = (body: string) => `---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\n${body}\n\nA note below the tables.\n`;
const cases: Array<[name: string, claim: string, content: string]> = [
  ['the claim is also a take', 'Door code is 4417', page(`${takes('Door code is 4417')}\n\n${facts('Door code is 4417')}`)],
  ['the claim is a take below the timeline marker', 'Door code is 4417', page(`${facts('Door code is 4417')}\n\n<!-- timeline -->\n\n${takes('Door code is 4417')}`)],
  ['the claim has a line break', 'Door code<br>is 4417', page(facts('Door code<br>is 4417'))],
  ['the claim has a line break written as <br/>', 'Door code<br/>is 4417', page(facts('Door code<br/>is 4417'))],
  ['the claim has a line break written as <br />', 'Door code<br />is 4417', page(facts('Door code<br />is 4417'))],
  ['the claim has a bar', 'Door code \\| 4417', page(facts('Door code \\| 4417'))],
  ['the claim has a line break and is also a take', 'Door code<br>is 4417', page(`${takes('Door code<br>is 4417')}\n\n${facts('Door code<br>is 4417')}`)],
];

const BREAK = 'Door code<br>is 4417';
/** What someone wrote into the file, in or beside the row the purge takes out: the page, and the edit of its file. */
const edits: Array<[name: string, content: string, edit: (file: string) => string]> = [
  ['a line below the tables', cases[0]![2], file => file.replace('A note below the tables.', 'A note below the tables.\nMy own line.')],
  ['a cell added to the row of the purged take', cases[0]![2], file => file.replace(/^(\| 2 \| Door code is 4417 \| take .*)$/m, '$1 my own note |')],
  ['the source of the purged row', page(facts(BREAK)), file => file.replace(/^(\| 2 \| .*)\| manual \|/m, '$1| my own note |')],
  ['the context of the purged row', page(facts(BREAK)), file => file.replace(/^(\| 2 \| .*\| manual \|).*$/m, '$1 my own note |')],
  ['a row in a code block that shows such a table', `${page(facts(BREAK))}\n\`\`\`markdown\n${facts(BREAK).replace(/^\| 2 .*\n/m, '')}\n\`\`\`\n`,
    file => file.replace(new RegExp(`\\n${FE}\\n\`\`\``), `\n| 2 | ${BREAK} | fact | 1.0 | world | medium | 2026-01-02 |  | manual | my own note |$&`)],
];

const op = ({ ctx }: ManagedBrain, name: string, params: object) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;

/** Runs the queued effects until none is open; what is still open after the wait is in the answer. */
async function settle({ engine }: ManagedBrain): Promise<string[]> {
  for (const deadline = performance.now() + testWaitMs(20_000); ; await Bun.sleep(50)) {
    await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
    const open = await engine.executeRaw<{ kind: string; error: string | null }>("SELECT kind, error_code AS error FROM persistence_effects WHERE state<>'committed'");
    if (!open.length || performance.now() > deadline) return open.map(effect => `${effect.kind} ${effect.error}`);
  }
}

const body = (file: string) => file.slice(file.indexOf('\n---\n') + 5).split('\n');

async function purge(brain: ManagedBrain, claim = 'Door code%'): Promise<Record<string, any>> {
  const [fact] = await brain.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact LIKE $1', [claim]);
  const dry = await op(brain, 'purge_fact', { id: Number(fact!.id), dry_run: true });
  expect(dry.stores.find((store: { store: string }) => store.store === 'canonical_markdown')).toMatchObject({ status: 'would_remove', remaining: 1 });
  const done = await op(brain, 'purge_fact', { id: Number(fact!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision });
  expect(done).toMatchObject({ state: 'committed' });
  return done;
}
const store = (receipt: Record<string, any>, name: string) => receipt.stores.find((entry: { store: string }) => entry.store === name);

test('the Git history check finds a claim that has <br/> in it, as prose and as a table cell', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-history-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
    git('init', '-q');
    for (const text of ['Use <br/> | literal', '| 1 | Use <br/> \\| literal | fact |', 'Use another break | literal']) {
      writeFileSync(join(root, 'page.md'), `${text}\n`);
      git('add', 'page.md'); git('commit', '-q', '-m', 'page');
      git('rm', '-q', 'page.md'); git('commit', '-q', '-m', 'away');
    }
    expect((await gitResidualCommits(root, ['page.md'], 'Use <br/> | literal')).remaining).toBe(4);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' });
  const setup = ({ root }: { root: string }) => {
    git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'content');
  };

  describe(`a purged claim leaves the page's file (${backend})`, () => {
    for (const [name, claim, content] of cases) {
      test(name, () => managedBrain(async brain => {
        const file = join(brain.root, `${slug}.md`);
        await brain.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
        await op(brain, 'put_page', { slug, content });
        expect(await settle(brain)).toEqual([]);
        const before = readFileSync(file, 'utf8');
        expect(before).toContain(claim);

        const receipt = await purge(brain);
        expect(receipt.residuals.find((entry: { store: string }) => entry.store === 'git_history')).toMatchObject({ remaining: 2 });
        expect(await settle(brain)).toEqual([]);

        // Every other line stays as it is; the take's number stays taken.
        const expected = body(before).flatMap(line => !line.includes(claim) ? [line] : line.includes('| take |') ? [RESERVED] : []);
        expect(body(readFileSync(file, 'utf8'))).toEqual(expected);
        expect(git(brain.root, 'show', `HEAD:${slug}.md`)).not.toContain('4417');
      }, { databaseUrl, setup }), 120_000);
    }

    test('a file an older version left with the claim in it loses it with the next write to the page', () => managedBrain(async brain => {
      const file = join(brain.root, `${slug}.md`);
      await op(brain, 'put_page', { slug, content: cases[0]![2] });
      expect(await settle(brain)).toEqual([]);
      const before = readFileSync(file, 'utf8');
      await purge(brain);
      expect(await settle(brain)).toEqual([]);
      writeFileSync(file, before);
      const { page: stored, revision } = (await brain.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await op(brain, 'put_page', { slug, content: page(stored.compiled_truth.replace('# Alice Example\n', '').replace('A note below the tables.', 'A new note.').trim()), expected_revision: revision });
      expect(await settle(brain)).toEqual([]);
      const after = readFileSync(file, 'utf8');
      expect([after.includes('4417'), after.includes('A new note.'), after.includes('Acme will grow')]).toEqual([false, true, true]);
    }, { databaseUrl, setup }), 120_000);

    for (const [name, content, edit] of edits) {
      test(`what someone wrote into the file stays, and so does the file: ${name}`, () => managedBrain(async brain => {
        const file = join(brain.root, `${slug}.md`);
        await op(brain, 'put_page', { slug, content });
        expect(await settle(brain)).toEqual([]);
        const edited = edit(readFileSync(file, 'utf8'));
        expect(edited.match(/my own/gi)?.length).toBeGreaterThan(0);
        writeFileSync(file, edited);
        await purge(brain);
        expect(await settle(brain)).toEqual([]);
        expect(readFileSync(file, 'utf8')).toBe(edited);
      }, { databaseUrl, setup }), 120_000);
    }

    test('the file of a synced page loses the claim, and a second purge takes out the next one', () => managedBrain(async brain => {
      const file = join(brain.root, `${slug}.md`);
      const content = page(`${takes('Door code is 4417')}\n\n${facts('Door code is 4417').replace(FE, `| 3 | Gate code<br>is 9981 | fact | 1.0 | world | medium | 2026-01-03 |  | manual |  |\n${FE}`)}`);
      mkdirSync(join(brain.root, 'people'), { recursive: true });
      writeFileSync(file, content);
      git(brain.root, 'add', `${slug}.md`); git(brain.root, 'commit', '-q', '-m', 'page');
      await performSync(brain.engine, { repoPath: brain.root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      await brain.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
      await purge(brain);
      expect(await settle(brain)).toEqual([]);
      const first = readFileSync(file, 'utf8');
      expect([first.includes('4417'), first.includes('9981'), first.includes('A note below the tables.')]).toEqual([false, true, true]);
      await purge(brain, 'Gate code%');
      expect(await settle(brain)).toEqual([]);
      const second = readFileSync(file, 'utf8');
      expect([second.includes('9981'), second.includes(RESERVED), second.includes('Acme will grow'), second.includes('A note below the tables.')]).toEqual([false, true, true, true]);
    }, { databaseUrl, setup }), 120_000);

    test('a .tmp file beside the page that holds the claim as a table cell stays, and the receipt names it', () => managedBrain(async brain => {
      const tmp = join(brain.root, `${slug}.md.tmp`);
      await op(brain, 'put_page', { slug, content: page(facts(BREAK)) });
      expect(await settle(brain)).toEqual([]);
      const draft = `My own draft.\n${facts(BREAK)}\n`;
      writeFileSync(tmp, draft);
      const receipt = await purge(brain);
      expect(store(receipt, 'fence_tmp_evidence')).toMatchObject({ status: 'out_of_scope', remaining: 1 });
      expect(receipt.residuals.find((entry: { store: string }) => entry.store === 'fence_tmp_evidence')?.detail).toContain(`${slug}.md.tmp`);
      expect(await settle(brain)).toEqual([]);
      expect(readFileSync(tmp, 'utf8')).toBe(draft);
    }, { databaseUrl, setup }), 120_000);
  });
}
