import { describe, expect, test, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatOpts, ChatResult } from '../../src/core/ai/gateway.ts';
import {
  listSkillScripts,
  runStage2Compress,
  skillScriptRefs,
  stage2Verdict,
  validateProposedScripts,
  wordCount,
  writeProposedScripts,
} from '../../src/core/skillopt/efficient-skill.ts';
import { parseOptimizerMeta } from '../../src/core/skillopt/reflect.ts';

/** A synthetic GitHub token, assembled at runtime so no credential-shaped literal is committed. */
const FAKE_PAT = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');

const SEED = '# Skill\n\nAlways list people. [pinned]\n';
const ANCHOR = SEED + '\n## Citations\nCite the source for every claim, in every answer, every single time, without exception.\n';
const SHORT = SEED + '\n## Citations\nCite every claim.\n';
const pt = (...m: number[]) => m.map((median, i) => ({ task_id: `t${i}`, median }));
const base = { seedText: SEED, anchorText: ANCHOR, anchorScore: 1, anchorPerTask: pt(1, 1), candidateText: SHORT, candidateScore: 1, candidatePerTask: pt(1, 1), existingScripts: [] as string[] };

describe('stage2Verdict', () => {
  test('accepts a shorter candidate that keeps A* and the GUARD rules', () => {
    const v = stage2Verdict(base);
    expect(v.accepted).toBe(true);
    expect(v.words_after).toBeLessThan(v.words_before);
  });

  test('never prunes from the seed', () => {
    expect(stage2Verdict({ ...base, anchorText: SEED }).reason).toBe('stage2_requires_stage1_anchor');
  });

  test('refuses any accuracy drop below A*', () => {
    expect(stage2Verdict({ ...base, candidateScore: 0.99 }).reason).toBe('stage2_accuracy_drop');
  });

  test('refuses a candidate that is not shorter', () => {
    expect(stage2Verdict({ ...base, candidateText: ANCHOR + 'More.\n' }).reason).toBe('stage2_not_smaller');
  });

  test('refuses references to scripts that do not exist yet', () => {
    const withRef = SEED + '\nRun scripts/check.mjs on the draft.\n';
    expect(stage2Verdict({ ...base, candidateText: withRef }).reason).toBe('stage2_dangling_script_ref');
    expect(stage2Verdict({ ...base, candidateText: withRef, existingScripts: ['scripts/check.mjs'] }).accepted).toBe(true);
  });

  test('applies GUARD non-regression against the anchor', () => {
    expect(stage2Verdict({ ...base, candidateText: '# Skill\nCite.\n' }).reason).toBe('stage2_pinned_rule_removed');
    expect(stage2Verdict({ ...base, candidatePerTask: pt(1, 0.5), candidateScore: 1 }).reason).toBe('stage2_soft_hurt_mastered');
  });
});

describe('proposed scripts', () => {
  test('keeps well-formed proposals and names why each other one was dropped', () => {
    const { accepted, dropped } = validateProposedScripts([
      { path: 'scripts/check.mjs', purpose: 'check', content: 'export const ok = 1;\n' },
      { path: '../escape.sh', content: 'x' },
      { path: 'scripts/empty.sh', content: '  ' },
      { path: 'scripts/key.sh', content: 'TOKEN=' + FAKE_PAT + '\n' },
      { path: 'scripts/wipe.sh', content: 'rm -rf "$1"\n' },
      { path: 'scripts/check.mjs', content: 'dup' },
    ]);
    expect(accepted.map((s) => s.path)).toEqual(['scripts/check.mjs', 'scripts/key.sh']);
    expect(dropped.map((d) => d.reason)).toEqual(['invalid_path', 'empty_content', 'unsafe_content', 'duplicate_path']);
    expect(validateProposedScripts('nope')).toEqual({ accepted: [], dropped: [] });
    const [keyed] = validateProposedScripts([{ path: 'scripts/ok.sh', purpose: 'calls the API with ' + FAKE_PAT, content: 'echo ok\n' }]).accepted;
    expect(keyed!.purpose).toBe('calls the API with ' + FAKE_PAT);
  });

  let dir = '';
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });

  test('proposals are written non-executable beside the skill, never into scripts/', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage2-'));
    const [file] = writeProposedScripts(dir, 'demo', [{ path: 'scripts/check.mjs', purpose: '', content: 'x\n' }]);
    expect(file).toBe(path.join(dir, 'demo', 'skillopt', 'proposed-scripts', 'check.mjs'));
    expect(fs.statSync(file!).mode & 0o777).toBe(0o644);
    expect(listSkillScripts(dir, 'demo')).toEqual([]);
    fs.mkdirSync(path.join(dir, 'demo', 'scripts'));
    fs.writeFileSync(path.join(dir, 'demo', 'scripts', 'real.sh'), '');
    expect(listSkillScripts(dir, 'demo')).toEqual(['scripts/real.sh']);
  });

  test('an existing proposal with the same name is kept and the new set is refused', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage2-'));
    const [file] = writeProposedScripts(dir, 'demo', [{ path: 'scripts/check.mjs', purpose: '', content: 'x\n' }]);
    fs.writeFileSync(file!, 'reviewed by hand\n');
    expect(() => writeProposedScripts(dir, 'demo', [{ path: 'scripts/new.mjs', purpose: '', content: 'n\n' }, { path: 'scripts/check.mjs', purpose: '', content: 'y\n' }])).toThrow(/already exists/);
    expect(fs.readFileSync(file!, 'utf8')).toBe('reviewed by hand\n');
    expect(fs.existsSync(path.join(path.dirname(file!), 'new.mjs'))).toBe(false);
  });

  test('a planted symlink is refused, never written through, and a linked folder is refused', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage2-'));
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'keep\n', { mode: 0o600 });
    const proposals = path.join(dir, 'demo', 'skillopt', 'proposed-scripts');
    fs.mkdirSync(proposals, { recursive: true });
    fs.symlinkSync(outside, path.join(proposals, 'check.mjs'));
    expect(() => writeProposedScripts(dir, 'demo', [{ path: 'scripts/check.mjs', purpose: '', content: 'x\n' }])).toThrow(/already exists/);
    expect(fs.lstatSync(path.join(proposals, 'check.mjs')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
    expect(fs.statSync(outside).mode & 0o777).toBe(0o600);
    fs.rmSync(proposals, { recursive: true });
    fs.symlinkSync(dir, proposals);
    expect(() => writeProposedScripts(dir, 'demo', [{ path: 'scripts/check.mjs', purpose: '', content: 'x\n' }])).toThrow(/symlink/);
  });
});

describe('optimizer reply parsing', () => {
  test('splits body from the meta block at the delimiter line', () => {
    const r = parseOptimizerMeta('# Body\ntext\n===SKILLOPT-META===\n{"root_cause":"rc","rationale":"why","predicted_outcome":"p","scripts":[]}');
    expect(r.body).toBe('# Body\ntext');
    expect(r.meta).toEqual({ root_cause: 'rc', rationale: 'why', predicted_outcome: 'p', scripts: [] });
  });

  test('no delimiter keeps the whole reply; a broken meta block is dropped from the body', () => {
    expect(parseOptimizerMeta('# Body').meta).toEqual({});
    expect(parseOptimizerMeta('# Body\n===SKILLOPT-META===\n{not json')).toEqual({ body: '# Body', meta: {} });
  });

  test('helpers count words and find script references', () => {
    expect(wordCount('  a b\n c ')).toBe(3);
    expect(skillScriptRefs('run scripts/a.sh then scripts/b.mjs; not myscripts/c.sh')).toEqual(['scripts/a.sh', 'scripts/b.mjs']);
    expect(skillScriptRefs('run ./scripts/c.sh, $SKILL_DIR/scripts/d.sh and ${SKILL_DIR}/scripts/e.sh; not ../scripts/f.sh or src/scripts/g.sh')).toEqual(['scripts/c.sh', 'scripts/d.sh', 'scripts/e.sh']);
  });
});

describe('runStage2Compress', () => {
  const reply = (text: string, stopReason: ChatResult['stopReason'] = 'end'): ChatResult => ({
    text, blocks: [{ type: 'text', text }], stopReason, model: 'stub', providerId: 'anthropic',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
  });
  const opts = { anchorBody: ANCHOR, checklist: 'TURN-0 SELF-CHECK', existingScripts: ['scripts/real.sh'], optimizerModel: 'stub', maxTokens: 4000 };

  test('sends the anchor, existing scripts and checklist with defensive framing; parses the reply', async () => {
    let sent: ChatOpts | undefined;
    const r = await runStage2Compress({ ...opts, memory: 'PRIOR OPTIMIZATION MEMORY x', chatFn: async (o) => { sent = o; return reply(`${SHORT}\n===SKILLOPT-META===\n{"rationale":"shorter"}`); } });
    expect(sent!.system).toContain('STAGE-2 COMPRESS');
    expect(sent!.system).toContain('defensive framing');
    const user = String(sent!.messages[0]!.content);
    expect(user).toContain('- scripts/real.sh');
    expect(user).toContain('PRIOR OPTIMIZATION MEMORY x');
    expect(user).toContain('TURN-0 SELF-CHECK');
    expect(r.newBody).toBe(SHORT.trim());
    expect(r.meta.rationale).toBe('shorter');
  });

  test('a truncated or failed call yields no body', async () => {
    expect((await runStage2Compress({ ...opts, chatFn: async () => reply(SHORT, 'length') })).error).toMatch(/^stage2_compress_truncated/);
    expect((await runStage2Compress({ ...opts, chatFn: async () => { throw new Error('down'); } })).error).toBe('stage2_compress_failed: down');
  });
});
