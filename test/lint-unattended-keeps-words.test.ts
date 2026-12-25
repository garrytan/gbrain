/**
 * #13987: the cycle's lint phase and the lint jobs run without anyone asking. They removed the first line of a note that
 * opens like an assistant's reply, up to its first period: "Sure! Here are the door codes: front 4512" vanished and
 * "he pays 1.5 million" became "5 million". Nothing named the note.
 *
 * Protects: an unattended run leaves every word of a note as written, on a plain folder and on a managed brain, and names
 * each note it does change; `gbrain lint --fix` removes whole announcing lines only. Existing lint tests start from real
 * preambles and never from a note whose own first sentence sounds like one.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixContent, lintContent, runLintCore } from '../src/commands/lint.ts';
import { __testing as dreamTesting } from '../src/commands/dream.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runCycle, runPhaseLint } from '../src/core/cycle.ts';
import { runUnattendedMaintenance } from '../src/core/maintenance/run.ts';
import { makeLintFixHandler } from '../src/core/minions/handlers/lint-fix.ts';
import { prepareRemoteJob } from '../src/core/minions/submission-authority.ts';
import { makeLintHandler } from '../src/core/minions/handlers/lint.ts';
import { operationsByName } from '../src/core/operations.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const FM = '---\ntitle: Note\ntype: note\ncreated: 2026-04-11\n---\n\n';
const REST = 'Call alice-example again on Monday.\n';

/** First sentences that carry the note's own content. */
const SAYS_SOMETHING = [
  'Sure! Here are the door codes: front 4512, back 9921.',
  'Certainly. Here is what bob-example agreed on: he pays 1.5 million by Friday.',
  'Absolutely. Here is where the spare key hangs, behind the boiler.',
  'Sure, here is 40 for the taxi, paid in cash.',
  'Of course. Here is the page where charlie-example signed: 12.',
  'Here is a page about bob-example owing us rent.',
  'Here is the page for Q3, revenue 1.2 million.',
  "I've updated the page about refunds, limit 50.",
  "I've created a brain page for acme-example. The renewal is due in May.",
  'Certainly! Here is the page for 李雷。尾款已付清。',
  'Certainly! Here is the page for Alice--debt fully repaid.',
  "I've created the brain page for Alice--debt fully repaid.",
  'Here is the page for [[people/alice-example]].',
  'Here is the page for `deploy_prod`:',
  'Here is the page for #incidents',
  'Certainly! Here is the page for Alice | Paid\n--- | ---\nBob | Unpaid',
  'Certainly! Here is the page\nwhere Alice signed the settlement.',
];
/** Lines a reader could take either way. */
const EITHER_WAY = [
  'Of course. Here is a detailed brain page for Acme Example.',
  'Here is the page for vacation requests:',
  'Sure! Here is the page.',
  "I've written the brain page for bob-example.",
];
const FIRST_LINES = [...SAYS_SOMETHING, ...EITHER_WAY];
const page = (line: string) => `${FM}${line}\n\n${REST}`;
const WRAPPED = `\`\`\`markdown\n${page(EITHER_WAY[0]!)}\`\`\`\n`;

const jobOf = (data: Record<string, unknown>) => ({ data, signal: new AbortController().signal }) as never;

async function stderrOf<T>(run: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  let stderr = '';
  const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { stderr += String(chunk); return true; }) as never);
  try { return { result: await run(), stderr }; } finally { spy.mockRestore(); }
}

describe('a person\'s own `gbrain lint --fix`', () => {
  for (const line of SAYS_SOMETHING) {
    test(`keeps: ${line}`, () => {
      for (const eol of ['\n', '\r\n']) for (const text of [page(line), `${line}\n\n${REST}`, `---\n---\n${line}\n\n${REST}`, `${FM}${line}\n`, line]) {
        const content = text.replace(/\n/g, eol);
        expect(lintContent(content, 'n.md').filter(i => i.rule === 'llm-preamble')).toEqual([]);
        expect(fixContent(content)).toBe(content);
      }
    });
  }

  test('removes a line that only announces the page, after showing it whole', () => {
    for (const line of EITHER_WAY) {
      expect(lintContent(page(line), 'n.md').find(i => i.rule === 'llm-preamble')!.message).toContain(`"${line}"`);
      expect(fixContent(page(line))).toBe(`${FM}${REST}`);
    }
  });

  test('never empties a note that is only that line', () => {
    for (const line of EITHER_WAY) for (const end of ['', '\n', '\n\n \n', '\n\n```markdown\n```\n', `\n\n${line}\n`]) {
      expect(fixContent(`${FM}${line}${end}`)).toContain(line);
      expect(fixContent(`${line}${end}`)).toContain(line);
    }
    expect(lintContent(`\`\`\`markdown\n${FM}${EITHER_WAY[2]}\n\`\`\`\n`, 'n.md').filter(i => i.rule === 'llm-preamble')).toEqual([]);
  });

  test('never takes the line out of a code example', () => {
    const line = 'Certainly! Here is the page.';
    expect(fixContent(`~~~~markdown\n~~~md\n${line}\n~~~\n~~~~\n`)).toBe(`~~~md\n${line}\n~~~\n`);
    expect(fixContent(`~~~~markdown\n~~~md\n${line}\n\nMore.\n~~~\n~~~~\n`)).toBe(`~~~md\n${line}\n\nMore.\n~~~\n`);
    for (const end of ['~~~\n', '\nMore.\n~~~\n', '\nMore.\n']) {
      const example = `---\n---\n~~~text\n---\n${line}\n${end}`;
      expect(fixContent(example)).toBe(example);
    }
  });
});

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;

  async function plainFolder(run: (engine: BrainEngine, root: string) => Promise<void>) {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-lint-words-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          expect(engine.kind).toBe(backend);
          const root = join(home, 'notes'); mkdirSync(root);
          await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
          await run(engine, root);
        } finally { await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }

  describe(`unattended lint (${backend})`, () => {
    test('plain folder: the nightly phase and the jobs, a remote agent\'s too, keep every first line, and the phase counts and names the ones it left', async () => {
      await plainFolder(async (engine, root) => {
        FIRST_LINES.forEach((line, i) => writeFileSync(join(root, `n${i}.md`), page(line)));
        const phase = await runPhaseLint(root, false, engine, undefined, 'default');
        await makeLintFixHandler(engine)(jobOf({ dir: root, sourceId: 'default' }));
        await makeLintHandler(engine)(jobOf({ dir: root, sourceId: 'default', fix: true }));
        // The same job submitted by a remote agent (remote=true).
        await engine.executeRaw("INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ('client-example', 'test-only', 'example', 'admin', 'default')");
        const remote = await prepareRemoteJob({ engine, config: { engine: engine.kind }, dryRun: false, remote: true, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
          auth: { token: 'test-only', clientId: 'client-example', principal: { kind: 'oauth_client', id: 'client-example' }, scopes: ['admin'], sourceId: 'default' } }, 'lint-fix', {});
        expect(await makeLintFixHandler(engine)(jobOf(remote.data))).toMatchObject({ pages_scanned: FIRST_LINES.length, total_fixed: 0, first_lines_left_total: EITHER_WAY.length });
        FIRST_LINES.forEach((line, i) => expect(readFileSync(join(root, `n${i}.md`), 'utf8')).toBe(page(line)));
        expect(phase).toMatchObject({ status: 'warn', details: { fixed: 0, write_path: 'filesystem' } });
        expect(phase.details.first_lines_left).toEqual(EITHER_WAY.map((_, i) => `n${SAYS_SOMETHING.length + i}.md`).sort());
        expect(phase.details.changed).toBeUndefined();
        expect(phase.summary).toContain(`${EITHER_WAY.length} note(s) open like an assistant's reply and were left as written`);
      });
    }, 120_000);

    test('managed brain: the nightly phase and the lint-fix job keep every first line in the page and in its file', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        expect(engine.kind).toBe(backend);
        for (const [i, line] of FIRST_LINES.entries()) {
          await operationsByName.put_page!.handler(ctx, { slug: `notes/n${i}`, content: page(line), request_id: randomUUID(), wait_ms: 30_000 });
        }
        const before = FIRST_LINES.map((_, i) => readFileSync(join(root, 'notes', `n${i}.md`), 'utf8'));
        const phase = await runPhaseLint(root, false, engine, undefined, 'default');
        await makeLintFixHandler(engine)(jobOf({ dir: root, sourceId: 'default' }));
        for (const [i, line] of FIRST_LINES.entries()) {
          expect(before[i]).toContain(line);
          expect(readFileSync(join(root, 'notes', `n${i}.md`), 'utf8')).toBe(before[i]!);
          expect((await engine.getPage(`notes/n${i}`, { sourceId: 'default' }))!.compiled_truth).toContain(line);
        }
        expect(phase.details).toMatchObject({ fixed: 0, fix_pending: 0, write_path: 'coordinator' });
      }, { databaseUrl });
    }, 180_000);

    test('plain folder: a changed note is named by the phase, the dream report, the job, the upkeep record and on stderr, and keeps its words', async () => {
      await plainFolder(async (engine, root) => {
        const file = join(root, 'wrapped.md');
        writeFileSync(join(root, 'plain.md'), page('An ordinary first line.'));

        writeFileSync(file, WRAPPED);
        const cycle = await stderrOf(() => runCycle(engine, { brainDir: root, phases: ['lint'], dryRun: false, sourceId: 'default' }));
        expect(readFileSync(file, 'utf8')).toBe(page(EITHER_WAY[0]!));
        expect(cycle.result.phases[0]!.details.changed).toEqual(['wrapped.md']);
        expect(cycle.stderr).toContain('[lint] changed wrapped.md\n');
        const printed: string[] = [];
        const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')); });
        try { dreamTesting.printHuman(cycle.result); } finally { log.mockRestore(); }
        expect(printed).toContain('      changed wrapped.md');

        writeFileSync(file, WRAPPED);
        const job = await stderrOf(async () => await makeLintFixHandler(engine)(jobOf({ dir: root, sourceId: 'default' })) as { changed_pages: string[] });
        expect(job.result.changed_pages).toEqual(['wrapped.md']);
        expect(job.stderr).toContain('[lint] changed wrapped.md\n');
        expect(readFileSync(file, 'utf8')).toBe(page(EITHER_WAY[0]!));

        writeFileSync(file, WRAPPED);
        const upkeep = await stderrOf(() => runUnattendedMaintenance(engine, { runner: 'test', capacityPaused: async () => null }));
        expect(upkeep.result.record!.steps.find(step => step.name === 'lint')!.changed).toEqual(['wrapped.md']);
        expect(readFileSync(file, 'utf8')).toBe(page(EITHER_WAY[0]!));
      });
    }, 180_000);

    test('managed brain: a changed note is named and keeps its words', async () => {
      await managedBrain(async ({ engine, root }) => {
        // put_page writes frontmatter first, so a wrapped page is one that came from disk.
        writeFileSync(join(root, 'wrapped.md'), WRAPPED);
        for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes']]) execFileSync('git', ['-C', root, ...args]);
        await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true });
        const { result: phase, stderr } = await stderrOf(() => runPhaseLint(root, false, engine, undefined, 'default'));
        expect(phase.details.changed).toEqual(['wrapped.md']);
        expect(stderr).toContain('[lint] changed wrapped.md\n');
        const stored = readFileSync(join(root, 'wrapped.md'), 'utf8');
        expect(stored).not.toContain('```');
        expect(stored).toContain(EITHER_WAY[0]!);
        expect(stored).toContain(REST.trim());
      }, { databaseUrl });
    }, 120_000);
  });
}

test('a note saved, removed or not UTF-8 since the scan read it is left as it is and not named as changed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-lint-words-saved-'));
  try {
    const file = join(root, 'a.md');
    const lint = (unattended: boolean, onPageScanned?: () => void) =>
      runLintCore({ target: root, fix: true, unattended, contentSanity: {}, typePack: null, onPageScanned });
    const newer = WRAPPED.replace(REST, `${REST}Alice confirmed the refund.\n`);
    for (const unattended of [true, false]) {
      writeFileSync(file, WRAPPED);
      expect(await lint(unattended, () => writeFileSync(file, newer))).toMatchObject({ total_fixed: 0, changed_pages: [] });
      expect(readFileSync(file, 'utf8')).toBe(newer);

      writeFileSync(file, WRAPPED);
      expect(await lint(unattended, () => rmSync(file))).toMatchObject({ total_fixed: 0, changed_pages: [] });
      expect(existsSync(file)).toBe(false);

      const latin1 = Buffer.from(WRAPPED.replace(REST, 'Caf\u00e9 at noon.\n'), 'latin1');
      writeFileSync(file, latin1);
      expect(await lint(unattended)).toMatchObject({ total_fixed: 0, changed_pages: [] });
      expect(readFileSync(file).equals(latin1)).toBe(true);
    }
    writeFileSync(file, newer);
    expect(await lint(true)).toMatchObject({ total_fixed: 1, changed_pages: ['a.md'] });
    expect(readFileSync(file, 'utf8')).toContain('Alice confirmed the refund.');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a run that fails later still names the note it had changed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-lint-words-fail-'));
  try {
    writeFileSync(join(root, 'a.md'), WRAPPED);
    writeFileSync(join(root, 'b.md'), WRAPPED);
    const changed: string[] = [];
    const { result: error, stderr } = await stderrOf(() => runLintCore({ target: root, fix: true, unattended: true, contentSanity: {}, typePack: null,
      onPageChanged: name => changed.push(name), onPageIssues: () => { throw new Error('later failure'); } }).then(() => null, (e: Error) => e));
    expect(error?.message).toBe('later failure');
    expect(changed).toEqual(['a.md']);
    expect(stderr).toContain('[lint] changed a.md\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
