/**
 * #13615 row 5: `gbrain bootstrap render` in a workspace made with "Use this template". Every file is there already, with its
 * placeholders. Render used to keep each one, mark the workspace initialized and exit 0.
 */
import { describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOOTSTRAP_TEMPLATES } from '../src/core/bootstrap/assets.ts';
import { readManifest } from '../src/core/bootstrap/format.ts';
import { setAnswer } from '../src/core/bootstrap/interview.ts';
import { BootstrapRenderError, describeFilled, renderWorkspace } from '../src/core/bootstrap/render.ts';

const PUBLISHED = join(import.meta.dir, '../templates/bootstrap/template-repo');
const DESTS = BOOTSTRAP_TEMPLATES.map(t => t.dest);
const ANSWERS: Record<string, string> = {
  AGENT_NAME: 'Trenton', PRINCIPAL_NAME: 'Alice Example', AGENT_PURPOSE: 'Keep the research notes in order.', AGENT_TOP_JOBS: '- notes\n- weekly memo',
  PRINCIPAL_CONTEXT: 'Runs a small lab.', VOICE_REGISTER: 'Direct.', PRINCIPAL_TIMEZONE: 'Europe/Lisbon', SOUL_WORLDVIEW: 'Small steps win.',
};
const PLACEHOLDER = /\{\{[A-Z0-9_]+\}\}/;

function workspace(published: boolean, edits: Record<string, (text: string) => string | Buffer> = {}): { ws: string; read: (path: string) => string } {
  const ws = mkdtempSync(join(tmpdir(), 'gbrain-template-clone-'));
  if (published) cpSync(PUBLISHED, ws, { recursive: true });
  const read = (path: string) => readFileSync(join(ws, path), 'utf8');
  for (const [path, edit] of Object.entries(edits)) writeFileSync(join(ws, path), edit(read(path)));
  for (const [key, value] of Object.entries(ANSWERS)) expect(setAnswer(ws, key, value)).toMatchObject({ ok: true });
  return { ws, read };
}

describe('gbrain bootstrap render in a "Use this template" clone', () => {
  test('fills every file as in an empty folder, and keeps the published ones as backups', () => {
    const clone = workspace(true), empty = workspace(false);
    const held = DESTS.filter(dest => PLACEHOLDER.test(clone.read(dest)));
    expect(held).toContain('SOUL.md');
    const result = renderWorkspace(clone.ws);
    renderWorkspace(empty.ws);
    for (const dest of DESTS) expect([dest, clone.read(dest)]).toEqual([dest, empty.read(dest)]);
    expect(result.written.sort()).toEqual([...held].sort());
    expect(result.filled).toEqual([]);
    expect(result.backups).toHaveLength(held.length);
    for (const path of result.backups) expect(clone.read(path)).toBe(readFileSync(join(PUBLISHED, path.split('/').slice(2).join('/')), 'utf8'));
    expect(readManifest(clone.ws)).toMatchObject({ state: 'initialized', manifest: { agent_name: 'Trenton' } });
    // Once filled, a file is the user's.
    expect(renderWorkspace(clone.ws)).toMatchObject({ written: [], filled: [], backups: [] });
  });

  test('a file edited before the first render keeps the edits and gets the answers', () => {
    const { ws, read } = workspace(true, {
      'SOUL.md': text => text.replace(/^Register: .*$/m, 'Register: {{VOICE_REGISTER}} And never before nine.') + '\n## Mine\n\nA line of my own.\n\n\n\n\nAnother one for {{PRINCIPAL_NAME}}.\n',
      'USER.md': text => text.replace(/^- \*\*Timezone:\*\*.*\n/m, ''),
    });
    const result = renderWorkspace(ws);
    const soul = read('SOUL.md');
    expect(soul).toContain('Register: Direct. And never before nine.\n');
    expect(soul).toEndWith('\n## Mine\n\nA line of my own.\n\n\n\n\nAnother one for Alice Example.\n');
    expect(soul).toContain('# SOUL.md — Trenton\n');
    expect(soul).not.toMatch(PLACEHOLDER);
    expect(read('USER.md')).toContain("TZ=Europe/Lisbon date");
    expect(read('USER.md')).not.toMatch(PLACEHOLDER);
    expect(result.filled).toEqual([{ dest: 'SOUL.md', unplaced: ['SOUL_WORLDVIEW'] }, { dest: 'USER.md', unplaced: [] }]);
    expect(describeFilled(result.filled)[0]).toContain('no line for your answer to SOUL_WORLDVIEW');
    expect(read(result.backups.find(path => path.endsWith('/SOUL.md'))!)).toContain('A line of my own.');
  });

  test('Windows line endings stay', () => {
    const crlf = (text: string) => text.replaceAll('\n', '\r\n');
    const { ws, read } = workspace(true, { 'SOUL.md': crlf, 'MEMORY.md': text => crlf(`${text}Mine.\n`) }), empty = workspace(false);
    renderWorkspace(ws);
    renderWorkspace(empty.ws);
    expect(read('SOUL.md')).toBe(crlf(empty.read('SOUL.md')));
    expect(read('MEMORY.md')).toBe(crlf(`${empty.read('MEMORY.md')}Mine.\n`));
  });

  test('a file with placeholders that is not UTF-8 stops the render before anything is written', () => {
    const { ws, read } = workspace(true, { 'USER.md': text => Buffer.from(`${text.replaceAll('—', '-')}Café\n`, 'latin1') });
    const before = DESTS.map(dest => readFileSync(join(ws, dest)).toString('latin1'));
    let refused: unknown;
    try { renderWorkspace(ws); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(BootstrapRenderError);
    expect(refused).toMatchObject({ code: 'not_utf8', message: expect.stringContaining('USER.md') });
    expect(DESTS.map(dest => readFileSync(join(ws, dest)).toString('latin1'))).toEqual(before);
    expect(existsSync(join(ws, '.gbrain-bootstrap-backups'))).toBe(false);
    expect(readManifest(ws).state).not.toBe('initialized');
    expect(read('SOUL.md')).toContain('{{AGENT_NAME}}');
  });

  test('a file without a placeholder is kept, whatever it holds', () => {
    const { ws, read } = workspace(true, { 'SOUL.md': () => 'My own file about {{output-from-skill}} and {{UNKNOWN_NAME}}.\n', 'USER.md': () => Buffer.from('Café\n', 'latin1') });
    const result = renderWorkspace(ws);
    expect(result.skipped).toEqual(expect.arrayContaining(['SOUL.md', 'USER.md']));
    expect(read('SOUL.md')).toBe('My own file about {{output-from-skill}} and {{UNKNOWN_NAME}}.\n');
    expect(readFileSync(join(ws, 'USER.md')).toString('latin1')).toBe('Café\n');
  });
});
