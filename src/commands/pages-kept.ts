/**
 * `gbrain pages kept` (kept-pages.ts): the owner's copies of the pages the nightly cleanup erased. Bare it lists them;
 * `show` prints one, `restore` brings its page back and `erase` deletes copies for good.
 */
import type { BrainEngine } from '../core/engine.ts';
import { currentCliWriteWait } from '../core/persistence/write-wait.ts';
import { strictArgsRefusal } from '../cli/strict-args.ts';
import { consentGate } from '../core/consent-cli.ts';
import { loadConfig } from '../core/config.ts';
import { opError, type OperationContext } from '../core/ops/contract.ts';
import { dropKeptPages, listKeptPages, readKeptRows, type KeptPage } from '../core/persistence/kept-pages.ts';
import { describeKeptFiles, recordDroppedFiles, settleDroppedFiles, sortDroppedFiles, type KeptFiles } from '../core/persistence/stored-files.ts';

const USAGE = `Usage: gbrain pages kept [<slug>] [--source <id>] [--json]
       gbrain pages kept show <id> [--json]
       gbrain pages kept restore <id> [--to <new slug>] [--json]
       gbrain pages kept erase <id>... [--yes] [--json]`;

const flag = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
const words = (args: readonly string[]) => args.filter((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--source' && args[i - 1] !== '--to');
const day = (at: string) => at.slice(0, 10);
const keptId = (raw: string | undefined): number => {
  const id = Number(raw);
  if (!raw || !Number.isSafeInteger(id) || id <= 0) throw opError('invalid_params', 'Name a kept copy by its number.', USAGE);
  return id;
};
const one = async (engine: BrainEngine, id: number): Promise<KeptPage> => {
  const [kept] = await listKeptPages(engine, { id });
  if (!kept) throw opError('not_found', `There is no kept copy ${id}.`, 'List the copies with gbrain pages kept.');
  return kept;
};

const LEFT: Record<string, string> = { facts: "fact(s) that aren't in its text", links: 'link(s)', older_versions: 'older version(s) of a long page', hidden_entries: 'takes or timeline entries that others could not see or whose event is gone', other_names: 'other name(s) of the page' };
/** Says what didn't come back with the page, and where it still is. */
const leftText = (result: Record<string, unknown>) => {
  const left = Object.entries(result.left_in_copy ?? {}).map(([kind, n]) => `${String(n)} ${LEFT[kind] ?? kind}`);
  return left.length ? `\nThese didn't come back by themselves: ${left.join(', ')}. They're still in the copy: gbrain pages kept show ${String(result.kept_id)} --json` : '';
};

export async function runPagesKept(engine: BrainEngine, args: string[]): Promise<void> {
  const refusal = strictArgsRefusal('pages', ['kept', ...args]);
  if (refusal) throw refusal;
  const json = args.includes('--json'), [first, ...rest] = words(args);
  const say = (value: Record<string, unknown>, text: string) => console.log(json ? JSON.stringify(value, null, 2) : text);
  if (first === 'show') {
    const kept = await one(engine, keptId(rest[0])), rows = await readKeptRows(engine, kept.id);
    const page = rows.pages?.[0] ?? {};
    const segments = new Map((rows.page_segment_texts ?? []).map(row => [row.sha256, String(row.body)]));
    const body = segments.size ? (rows.page_body_manifest ?? []).filter(row => row.gen_to === null).sort((a, b) => Number(a.seq) - Number(b.seq)).map(row => segments.get(row.sha256) ?? '').join('')
      : [page.compiled_truth, page.timeline].filter(Boolean).join('\n\n');
    return say({ ...kept, rows }, `# ${String(page.title ?? kept.slug)}\n${kept.source_id}/${kept.slug}, deleted ${day(kept.deleted_at)}\n\n${body}`);
  }
  if (first === 'restore') {
    const { restoreKeptPage } = await import('../core/persistence/kept-restore.ts');
    const ctx: OperationContext = { engine, config: loadConfig() ?? { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', writeWaitMs: currentCliWriteWait().waitMs,
      logger: { info: console.error, warn: console.warn, error: console.error } };
    const result = await restoreKeptPage(ctx, keptId(rest[0]), flag(args, '--to'));
    return say(result, `Restored ${String(result.source_id)}/${String(result.slug)}.${result.visibility ? ' It is private.' : ''}${leftText(result)}`);
  }
  if (first === 'erase') {
    const kept = await Promise.all(rest.map(raw => one(engine, keptId(raw))));
    if (!kept.length) throw opError('invalid_params', 'Name the copies to erase by number.', USAGE);
    const names = kept.map(k => `${k.source_id}/${k.slug}`).join(', '), argv = ['gbrain', 'pages', 'kept', 'erase', ...kept.map(k => String(k.id)), ...(json ? ['--json'] : [])];
    const authorized = await consentGate({ command: 'pages kept erase', effects: ['destructive'], actor: 'agent', what: `Erase the kept copies of ${names}`,
      why: 'A kept copy is often the only place the text of a deleted page still exists.', risk: 'An erased copy can only come back from a backup.',
      user_message: `Erase the kept copies of ${names} for good? Only a backup can bring them back.`, argv: [...argv, '--yes'], preview_argv: ['gbrain', 'pages', 'kept', '--json'], args }, { json });
    if (!authorized) return;
    let copies = 0;
    const left: string[] = [], keptFiles: KeptFiles = { stored: [], folder: [] };
    const ctx = { engine, config: loadConfig() ?? { engine: engine.kind } };
    for (const k of kept) {
      const gone = await engine.transaction(async tx => {
        const dropped = await dropKeptPages(tx, k.source_id, { ids: [k.id] });
        await recordDroppedFiles(tx, k.source_id, dropped.files);
        return dropped;
      });
      copies += gone.copies;
      const settled = await settleDroppedFiles(ctx, k.source_id, sortDroppedFiles(gone.files));
      left.push(...settled.left); keptFiles.stored.push(...settled.kept.stored); keptFiles.folder.push(...settled.kept.folder);
      if (settled.kept.unchecked) keptFiles.unchecked = true;
    }
    const { said, next } = describeKeptFiles(keptFiles);
    return say({ erased: copies, ...(left.length ? { files_left: left } : {}), ...(keptFiles.stored.length ? { files_kept: keptFiles.stored } : {}), ...(keptFiles.folder.length ? { folder_files: keptFiles.folder } : {}), ...(next.length ? { message: said.join(' '), next } : {}) },
      [`Erased ${copies} kept cop${copies === 1 ? 'y' : 'ies'}.${left.length ? ` Not deleted from storage: ${left.join(', ')}` : ''}`, ...said, ...next].join('\n'));
  }
  const kept = await listKeptPages(engine, { slug: first, sourceId: flag(args, '--source') });
  say({ kept }, kept.length ? [...kept.map(k => `${k.id}  ${k.source_id}/${k.slug}  deleted ${day(k.deleted_at)}${k.restored_at ? `, restored ${day(k.restored_at)}` : ''}`),
    'Bring one back with gbrain pages kept restore <id>.'].join('\n') : 'No kept copies.');
}
