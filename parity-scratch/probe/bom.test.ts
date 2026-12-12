import { test } from 'bun:test';
import { PGLiteEngine } from '/var/tmp/ra/wt-parity-edge-inputs/src/core/pglite-engine.ts';
test('bom', async () => {
  const e = new PGLiteEngine();
  await e.connect({ engine: 'pglite' } as any);
  await e.initSchema();
  const t = String.fromCharCode(0xfeff) + 'start';
  const p = await e.putPage('notes/b', { type: 'note', title: t, compiled_truth: t, timeline: '' });
  const r = await e.getPage('notes/b');
  console.log('RESULT', [...r!.title].map(c => c.charCodeAt(0).toString(16)).join(' '), [...p.title].map(c => c.charCodeAt(0).toString(16)).join(' '));
  const raw = await e.executeRaw("select title, length(title) l from pages where slug='notes/b'");
  console.log('RAW', [...(raw[0] as any).title].map((c: string) => c.charCodeAt(0).toString(16)).join(' '));
  const raw2 = await e.executeRaw("select compiled_truth, frontmatter, title from pages where slug='notes/b'");
  console.log('RAW2', [...(raw2[0] as any).title].length);
  console.log('PAGEKEYS', [...(r as any).title].length, [...(p as any).title].length);
  await e.disconnect();
});
