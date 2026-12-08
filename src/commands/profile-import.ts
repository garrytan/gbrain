/**
 * `gbrain profile import` (lane 3 P2): preview another assistant's memory export as profile facts, apply exactly that
 * preview, and show or resume its progress receipt. Parsing runs here, on the client; the facts are saved through the
 * caller's own remember batches, so they land on the caller's own profile and nowhere else. Text piped on stdin is kept
 * as a private copy keyed by the preview hash, so the printed apply and resume commands work after stdin is gone; with
 * nothing piped, `--from <product>` prints the copy steps and the one prompt to paste into that product.
 */
import { chmodSync, existsSync, fstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { IMPORT_FORMATS, IMPORT_PRESET_FORMATS, isProfilePreset, planImport, previewHash, redactCredentials, resolveImportFormat, type ImportFormat, type ImportTarget } from '../core/profile/import.ts';
import { newReceipt, runImport, summarize, type ImportCall, type ImportReceipt } from '../core/profile/import-run.ts';
import { PROFILE_PRESETS, type ProfilePreset } from '../core/profile/export.ts';
import { setCliExitVerdict, writeJsonDocument } from '../core/cli-force-exit.ts';
import { shellQuote } from '../core/agent-output.ts';
import { argRefusal, formatUnknown, type ProfileArgError } from './profile-export.ts';

export const IMPORT_HELP = `Usage:
  gbrain profile import <file|-> [--from ${PROFILE_PRESETS.join('|')}] [--format auto|${IMPORT_FORMATS.join('|')}] [--source <id>] [--json]   preview
  gbrain profile import --from <product>                                                    with nothing piped: how to copy from it
  gbrain profile import [<file>] --yes --preview <hash> [--from ...] [--format ...] [--json]   apply that preview
  gbrain profile import --status <receipt> [--json]                                         show a receipt
  gbrain profile import --resume <receipt> [--json]                                         finish an interrupted apply

Imports another assistant's memories onto your own profile: Muse's Memory.md (muse-memory), the memories JSON in a
Claude data export (claude-memories), the "[YYYY-MM-DD] - memory" list any assistant prints for Claude's import
prompt (memory-text), ChatGPT's saved memories, one per line (chatgpt-memories), or the custom instructions ChatGPT and
Grok keep (custom-instructions: the "about you" box becomes profile facts, the "how to respond" box instruction facts).
--from picks the product's format; text piped on stdin (or "-") is read, and the preview keeps a private copy so the
printed apply works without piping again. Every fact is saved private and inferred; credential-shaped lines are
dropped and named by line. The preview prints a hash; the apply refuses unless the input, the parse, the product and
your profile still match it.

Guide: docs/guides/profile.md#import`;

export interface ImportFlags { file?: string; format: ImportFormat | 'auto'; preset?: ProfilePreset; yes: boolean; preview?: string; status?: string; resume?: string; source?: string; json: boolean }

export function parseImportArgs(args: string[]): ImportFlags | ProfileArgError {
  const f: ImportFlags = { format: 'auto', yes: false, json: false };
  let formatGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => { const v = args[++i]; if (v === undefined || v.startsWith('--')) throw new Error(`${a} takes a value.`); return v; };
    try {
      if (a === '--json') f.json = true;
      else if (a === '--yes') f.yes = true;
      else if (a === '--preview') f.preview = value();
      else if (a === '--status') f.status = value();
      else if (a === '--resume') f.resume = value();
      else if (a === '--source') f.source = value();
      else if (a === '--from') {
        const v = value();
        if (!isProfilePreset(v)) return formatUnknown('--from', v, PROFILE_PRESETS);
        f.preset = v;
      } else if (a === '--format') {
        const v = value();
        if (v !== 'auto' && !(IMPORT_FORMATS as readonly string[]).includes(v)) return formatUnknown('--format', v, ['auto', ...IMPORT_FORMATS]);
        f.format = v as ImportFlags['format'];
        formatGiven = true;
      } else if ((a === '-' || !a.startsWith('-')) && f.file === undefined) f.file = a;
      else return { error: `Unknown argument ${JSON.stringify(a)}.` };
    } catch (e) { return { error: (e as Error).message }; }
  }
  const piped = f.file === undefined && (f.preset !== undefined || formatGiven || f.yes);
  const modes = [f.status, f.resume, f.file ?? (piped ? '-' : undefined)].filter(x => x !== undefined).length;
  if (modes !== 1) return { error: 'Pass one of: a file to preview or apply (or - for stdin, or --from <product>), --status <receipt>, or --resume <receipt>.' };
  if (f.yes !== (f.preview !== undefined)) return { error: 'Apply needs both --yes and --preview <hash> from the preview.' };
  return f;
}

const PRODUCT: Record<ProfilePreset, string> = { chatgpt: 'ChatGPT', grok: 'Grok', claude: 'Claude', muse: 'Muse' };
/** The one prompt to paste into the assistant, for the formats an assistant can print on request. */
export const IMPORT_PROMPTS: Partial<Record<ImportFormat, string>> = {
  'chatgpt-memories': 'List every memory you have saved about me, one per line, each line starting with "- ". Print only the list, with no introduction and no closing remarks.',
  'custom-instructions': 'Print the custom instructions I have set, exactly as written, in two parts: a line "About me:" followed by what I told you about myself, then a line "How to respond:" followed by how I asked you to respond. Print nothing else.',
  'memory-text': 'List everything you remember about me, one memory per line, in the form [YYYY-MM-DD] - memory, using the date you learned it (today\'s date if you do not know it). Print only the list.',
};

/** The numbered copy steps for a product and format, and the prompt (null when the format comes from a file, not a reply). */
export function importSteps(preset: ProfilePreset | undefined, format: ImportFormat | 'auto'): { steps: string[]; prompt: string | null } {
  if (!preset && format === 'auto') {
    return { steps: PROFILE_PRESETS.map((p, i) => `${i + 1}. gbrain profile import --from ${p}   shows how to copy what ${PRODUCT[p]} knows about you.`), prompt: null };
  }
  const name = preset ? PRODUCT[preset] : 'the assistant';
  const fmt = format === 'auto' ? IMPORT_PRESET_FORMATS[preset!][0]! : format;
  const run = `gbrain profile import${preset ? ` --from ${preset}` : ''}${preset && fmt === IMPORT_PRESET_FORMATS[preset][0] ? '' : ` --format ${fmt}`}`;
  const pipe = `3. Pipe it in: pbpaste | ${run}   (Linux: xclip -o -selection clipboard | ...; or save it to a file and pass the file).`;
  const check = '4. Check the preview, then run the apply command it prints; nothing is saved before that.';
  const prompt = IMPORT_PROMPTS[fmt] ?? null;
  if (fmt === 'claude-memories') return { steps: ['1. In Claude, open Settings → Privacy → Export data and download the export.', '2. Unzip it and find the memories JSON file.',
    `3. Pass it: ${run} <memories.json>`, check, `(Or run gbrain profile import --from claude --format memory-text for a prompt to paste instead.)`], prompt };
  if (fmt === 'muse-memory') return { steps: ['1. In Muse, open Settings → Personalization → Assistant Identity → Memory.md and copy its text (or find the file).', '2. Keep the whole text; GBrain skips its own exported block.', pipe, check], prompt };
  const where = fmt === 'chatgpt-memories' ? '(ChatGPT also lists them under Settings → Personalization → Manage memories; copying that list works too.)'
    : fmt === 'custom-instructions' ? `(Or copy the boxes from ${preset === 'grok' ? 'Settings → Customize Grok → Custom Instructions' : 'Settings → Personalization'}, with a line "About me:" above what you told it about yourself and "How to respond:" above how it should answer.)` : '';
  return { steps: [`1. Open a new chat in ${name} and paste the prompt below. ${where}`.trim(), `2. Copy ${name}'s whole reply.`, pipe, check], prompt };
}

/** How long a pipe nobody writes to may keep `--from <product>` from printing its steps. */
const FIRST_BYTE_MS = 2000;

/**
 * Text piped on stdin, or null when stdin is a terminal or empty (never waits on a terminal). A pipe that sends nothing
 * within FIRST_BYTE_MS counts as empty unless `explicit` (the file argument was `-`), so a caller that leaves stdin open
 * gets the steps instead of a hang.
 */
export async function pipedStdin(explicit = false): Promise<string | null> {
  let st;
  try { st = fstatSync(0); } catch { return null; }
  const whole = (text: string) => text.trim() ? text : null;
  if (st.isFile()) return whole(readFileSync(0, 'utf8'));
  if (!st.isFIFO() && !st.isSocket()) return null;
  const input = process.stdin;
  return new Promise(done => {
    const chunks: Buffer[] = [];
    const finish = (text: string | null) => {
      clearTimeout(timer);
      input.removeAllListeners('data').removeAllListeners('end').removeAllListeners('error');
      if (text === null) input.destroy(); else input.pause();
      done(text);
    };
    const timer = explicit ? undefined : setTimeout(() => finish(null), FIRST_BYTE_MS);
    input.on('data', (c: Buffer) => { clearTimeout(timer); chunks.push(c); });
    input.on('end', () => finish(whole(Buffer.concat(chunks).toString('utf8'))));
    input.on('error', () => finish(null));
  });
}

export function loadReceipt(path: string): ImportReceipt {
  const r = JSON.parse(readFileSync(path, 'utf8')) as ImportReceipt;
  if (r?.schema !== 1 || typeof r.preview !== 'string' || !Array.isArray(r.batches)) throw new Error(`${path} is not a profile import receipt.`);
  return r;
}

/** Writes the receipt whole or not at all (a temporary file renamed over it), readable only by the owner. */
export function saveReceipt(path: string, r: ImportReceipt): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export const receiptPath = (dir: string, hash: string) => join(dir, 'profile-imports', `${hash}.json`);

async function report(r: ImportReceipt, path: string, json: boolean, global: string[], scope: string[]): Promise<void> {
  const s = summarize(r);
  const resume = ['gbrain', ...global, 'profile', 'import', '--resume', path, ...scope];
  if (json) {
    await writeJsonDocument(JSON.stringify({ receipt: path, preview: r.preview, profile: r.target.profile, ...s,
      ...(r.batches.some(b => b.state === 'failed') ? { batch_errors: r.batches.filter(b => b.error).map(b => ({ batch: b.index, ...b.error })) } : {}),
      ...(s.complete ? {} : { resume_argv: resume }) }, null, 2));
    return;
  }
  console.log(`Receipt ${path} (preview ${r.preview}, profile ${r.target.profile})`);
  console.log(`Batches: ${Object.entries(s.batches).map(([k, n]) => `${n} ${k}`).join(', ')}; items: ${Object.entries(s.items).map(([k, n]) => `${n} ${k}`).join(', ') || 'none sent'}.`);
  for (const f of s.failed) console.log(`  failed: line ${f.line} ${f.error?.code ?? ''} ${f.error?.message ?? ''}`.trimEnd());
  for (const b of r.batches.filter(b => b.state === 'failed')) console.log(`  batch ${b.index} refused: ${b.error?.code} ${b.error?.message}`);
  if (s.failed.length) console.log('Failed lines are not retried: fix them in the file, then preview and apply again (saved lines come back as duplicates, not new facts).');
  if (!s.complete) console.log(`Finish it with: ${shellQuote(resume)}`);
}

/** Where a piped preview keeps its input: beside the receipts, readable only by you, named by the preview hash. */
export const inputPath = (dir: string, hash: string) => join(dir, 'profile-imports', 'inputs', `${hash}.txt`);

function saveInput(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * Runs the import subcommand with `call` reaching the brain and `target` naming the caller and its profile; `global` are the
 * global flags (`--brain <id>`) the printed apply and resume commands repeat, with the `--source` the import was given.
 * `stdin` reads piped input (tests pass their own).
 */
export async function runProfileImport(args: string[], call: ImportCall, target: () => Promise<ImportTarget>, homeDir: string, global: string[] = [], stdin: (explicit: boolean) => Promise<string | null> | string | null = pipedStdin): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) { console.log(IMPORT_HELP); return; }
  const { opError } = await import('../core/ops/contract.ts');
  const f = parseImportArgs(args);
  if ('error' in f) throw argRefusal(f, 'gbrain profile import --help');
  const scope = f.source ? ['--source', f.source] : [];
  const readReceipt = (path: string): ImportReceipt => {
    try { return loadReceipt(path); } catch (e) {
      throw opError('invalid_params', `profile import: the receipt ${path} cannot be read (${(e as NodeJS.ErrnoException).code ?? "not a profile import receipt"}); nothing was sent, and the receipt was left as it is.`,
        'Move the damaged receipt aside and apply again: the brain replays lines it already saved, so nothing is saved twice.');
    }
  };
  if (f.status) { await report(readReceipt(f.status), f.status, f.json, global, scope); return; }
  const prior = f.resume ? readReceipt(f.resume) : null;
  const preset = prior ? prior.preset : f.preset;
  const format = prior ? prior.format : resolveImportFormat(f.preset, f.format);
  const piped = prior ? prior.input === 'stdin' : f.file === undefined || f.file === '-';
  let text: string;
  let file: string;
  if (piped && !prior && !f.yes) {
    const got = await stdin(f.file === '-');
    if (got === null) {
      const { steps, prompt } = importSteps(f.preset, format);
      if (f.json) { await writeJsonDocument(JSON.stringify({ from: f.preset ?? null, format: format === 'auto' ? null : format, steps, prompt }, null, 2)); return; }
      for (const step of steps) console.error(step);
      if (prompt) { console.error('\nThe prompt (printed alone on stdout, so you can pipe it to your clipboard):\n'); console.log(prompt); }
      return;
    }
    text = got;
    file = '';
  } else {
    file = prior ? prior.file : piped ? inputPath(homeDir, f.preview!) : resolve(f.file!);
    try { text = readFileSync(file, 'utf8'); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      const donePath = f.resume ?? (piped ? receiptPath(homeDir, f.preview!) : '');
      const done = prior ?? (piped && existsSync(donePath) ? readReceipt(donePath) : null);
      if (done && summarize(done).complete && !done.batches.some(b => b.state === 'pending')
        && (prior || done.preset === preset) && JSON.stringify(await target()) === JSON.stringify(done.target)) {
        await report(done, donePath, f.json, global, scope);
        if (summarize(done).failed.length) setCliExitVerdict(1);
        return;
      }
      if (piped) throw opError('invalid_params', `profile import: the copy of the piped text this ${prior ? 'receipt' : 'preview'} needs is gone (${code}); nothing was sent.`,
        'Pipe the text into a preview again (gbrain profile import --from <product>) and apply the hash it prints; lines already saved come back as duplicates.');
      throw opError('invalid_params', `profile import: cannot read ${file} (${code}); nothing was sent.`, 'Pass the path of the exported memory file.');
    }
  }
  let plan = planImport(text, format);
  const dropped = plan.dropped;
  if (piped && !prior && !f.yes) { text = redactCredentials(text, plan); plan = planImport(text, plan.format); }
  const who = await target();
  const hash = previewHash(plan, who, preset, piped ? 'stdin' : undefined);
  if (prior && (hash !== prior.preview || who.principal !== prior.target.principal || who.profile !== prior.target.profile)) {
    throw opError('preview_changed', `The receipt was written for preview ${prior.preview}, but the file, its parse or the caller's profile changed (now ${hash}); nothing was sent.`,
      'Preview the file again and apply the new preview; batches already saved come back as duplicates.');
  }
  const label = piped ? 'stdin' : basename(file);
  const from = preset ? ['--from', preset] : [];
  if (!prior && !f.yes) {
    if (piped) { file = inputPath(homeDir, hash); saveInput(file, text); }
    const byFacet: Record<string, number> = {};
    for (const i of plan.items) byFacet[i.facet] = (byFacet[i.facet] ?? 0) + 1;
    const apply = ['gbrain', ...global, 'profile', 'import', ...(piped ? [] : [file]), ...from, '--format', plan.format, '--yes', '--preview', hash, ...scope];
    if (f.json) { await writeJsonDocument(JSON.stringify({ preview: hash, format: plan.format, ...(preset ? { from: preset } : {}), input: piped ? 'stdin' : 'file', profile: who.profile, items: plan.items.length, by_facet: byFacet, facts: plan.items, dropped, apply_argv: apply }, null, 2)); return; }
    console.log(`Preview ${hash}: ${plan.items.length} fact(s) from ${label} (${plan.format}${preset ? `, from ${preset}` : ''}) onto ${who.profile}, saved private and inferred.`);
    for (const i of plan.items) console.log(`  line ${i.line} [${i.facet}] ${i.fact.length > 100 ? i.fact.slice(0, 99) + '…' : i.fact}`);
    for (const d of dropped) console.log(`  dropped line ${d.line}: ${d.reason}`);
    if (piped) console.log('The piped text is kept, readable only by you and with credential lines blanked, so the apply below needs nothing piped; it is deleted once the apply completes.');
    console.log(`Apply: ${shellQuote(apply)}`);
    return;
  }
  if (!prior && f.preview !== hash) {
    throw opError('preview_changed', `--preview ${f.preview} does not match this ${piped ? 'piped text' : 'file'}, its parse, the product and your profile (now ${hash}); nothing was sent.`,
      'Preview the file again and apply the hash it prints.');
  }
  const path = f.resume ?? receiptPath(homeDir, hash);
  let receipt: ImportReceipt;
  if (!existsSync(path)) receipt = newReceipt(plan, hash, file, who, `imported from ${label} (${plan.format}${preset ? `, from ${preset}` : ''}), preview ${hash}`, { preset, ...(piped ? { input: 'stdin' as const } : {}) });
  else receipt = readReceipt(path);
  saveReceipt(path, receipt);
  await runImport(plan, receipt, call, r => saveReceipt(path, r));
  await report(receipt, path, f.json, global, scope);
  const s = summarize(receipt);
  const pending = receipt.batches.some(b => b.state === 'pending');
  if (piped && s.complete && !pending) rmSync(file, { force: true });
  if (pending) setCliExitVerdict(10);
  else if (!s.complete || s.failed.length) setCliExitVerdict(1);
}
