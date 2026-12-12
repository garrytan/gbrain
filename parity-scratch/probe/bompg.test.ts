import { test } from 'bun:test';
import { isolatedPersistencePostgres } from '/var/tmp/ra/wt-parity-edge-inputs/test/helpers/persistence-postgres.ts';
const hex = (s: string) => [...s].map(c => c.charCodeAt(0).toString(16)).join(' ');
test('bompg', async () => {
  const { engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const t = String.fromCharCode(0xfeff) + 'start';
  const p = await engine.putPage('notes/b', { type: 'note', title: t, compiled_truth: t, timeline: '' });
  const r = await engine.getPage('notes/b');
  console.log('PGRES', hex(p.title), '|', hex(r!.title), '|', hex(r!.compiled_truth));
  const raw = await engine.executeRaw("select title, length(title) l, octet_length(title) o from pages where slug='notes/b'");
  console.log('PGRAW', hex((raw[0] as any).title), (raw[0] as any).l, (raw[0] as any).o);
  await close();
});
