/**
 * `gbrain profile export` (lane 3 P3): your own profile as text another assistant keeps. It reads the profile through
 * context_pack {profile: true} (in process locally, over MCP on a thin client) and writes nothing to the brain. Only
 * world-visible facts leave by default; --include-private (or --include <fact ids>) adds private ones with a warning,
 * because the exported text is outside gbrain's access control. --for <product> picks the format and, for ChatGPT and
 * Grok, the boxes and their character limits; --preview lists exactly what would leave before anything is written.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EXPORT_FORMATS, EXPORT_PRESET_FORMAT, INSTRUCTION_BOXES, isFacetFilter, mergeMuseBlock, PROFILE_PRESETS, renderCustomInstructions, renderMarkdown, renderMemoryText,
  renderMuseBlock, selectFacts, type ExportFormat, type InstructionsExport, type ProfilePreset, type RenderedBox } from '../core/profile/export.ts';
import { PROFILE_CLAIM_CAP, type ProfileBlock, type ProfileFact } from '../core/profile/read.ts';
import type { ImportCall } from '../core/profile/import-run.ts';
import { opError } from '../core/ops/contract.ts';
import { fileNotUtf8 } from '../core/file-encoding.ts';
import { replaceSignedStorageLinks } from '../core/signed-storage-links.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';

export const EXPORT_HELP = `Usage:
  gbrain profile export --for ${PROFILE_PRESETS.join('|')} [--preview] [--json]          print it for that assistant
  gbrain profile export --format ${EXPORT_FORMATS.join('|')} [--json]
  gbrain profile export --format muse-memory --into <Memory.md> [--json]                  update Muse's memory file
Selection: [--facets diet,style,instruction,...] [--include <fact id>,...] [--include-private]
ChatGPT and Grok: [--box about|instructions] [--max-chars <n>]

Exports your own profile for another assistant: ChatGPT's two custom-instructions boxes or Grok's one, each filled up to
that product's character limit (custom-instructions, --for chatgpt or grok), the "[YYYY-MM-DD] - memory" list Claude's
memory import reads (memory-text, --for claude), a marked GBrain block for Muse's Memory.md (muse-memory, --for muse) or
a readable page (markdown). Only facts visible to everyone are exported; --include adds the private facts you name by
id and --include-private adds all of them (allergies are private by default), and the text then sits outside gbrain's
access control. --preview lists every fact that would go out, the private ones left out and those that do not fit,
and writes nothing. --into replaces the previous GBrain block in the file and leaves your own lines alone; a file with
a damaged block is refused and left untouched. Nothing is written to the brain.

Guide: docs/guides/profile.md#export`;

export interface ExportFlags {
  format?: ExportFormat; preset?: ProfilePreset; includePrivate: boolean; include?: string[]; facets?: string[];
  maxChars?: number; box?: string; preview?: true; into?: string; json: boolean;
}

/** A flag refusal; code names a profile refusal (registered in error-registry.ts), else it is invalid_params. */
export interface ProfileArgError { error: string; code?: 'profile_format_unknown' | 'profile_flag_conflict' }

/** A flag value no format or product answers to, with the values that work. */
export const formatUnknown = (flag: string, value: string, allowed: readonly string[]): ProfileArgError =>
  ({ error: `${flag} takes ${allowed.join(', ')}; got ${JSON.stringify(value)}.`, code: 'profile_format_unknown' });

/** The refusal a ProfileArgError throws; `help` names the command whose --help lists the forms. */
export function argRefusal(e: ProfileArgError, help: string) {
  const fix = e.code === 'profile_flag_conflict' ? `Drop one of the two flags; ${help} lists the forms.` : `${help} lists the forms.`;
  return opError(e.code ?? 'invalid_params', `${e.error} Nothing was read or written.`, fix,
    e.code ? { legacy_error: 'invalid_params', reason: e.code, docs: 'docs/guides/profile.md#presets' } : {});
}

export function parseExportArgs(args: string[]): ExportFlags | ProfileArgError {
  const f: ExportFlags = { includePrivate: false, json: false };
  const list = (v: string) => v.split(',').map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') f.json = true;
    else if (a === '--include-private') f.includePrivate = true;
    else if (a === '--preview') f.preview = true;
    else if (['--format', '--for', '--into', '--include', '--facets', '--max-chars', '--box'].includes(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) return { error: `${a} takes a value.` };
      if (a === '--into') f.into = v;
      else if (a === '--include') f.include = [...(f.include ?? []), ...list(v)];
      else if (a === '--box') f.box = v;
      else if (a === '--facets') {
        f.facets = [...(f.facets ?? []), ...list(v).map(s => s.toLowerCase())];
        const bad = f.facets.find(x => !isFacetFilter(x));
        if (bad) return { error: `--facets takes facet names (diet, allergy, size or size.<item>, brand, style, constraint, schedule, household, instruction, other, preference); got ${JSON.stringify(bad)}.` };
      } else if (a === '--max-chars') {
        const n = Number(v);
        if (!Number.isInteger(n) || n <= 0 || n > 100_000) return { error: `--max-chars takes a whole number of characters from 1 to 100000; got ${JSON.stringify(v)}.` };
        f.maxChars = n;
      } else if (a === '--for') {
        if (!(PROFILE_PRESETS as readonly string[]).includes(v)) return formatUnknown('--for', v, PROFILE_PRESETS);
        f.preset = v as ProfilePreset;
      } else if ((EXPORT_FORMATS as readonly string[]).includes(v)) f.format = v as ExportFormat;
      else return formatUnknown('--format', v, EXPORT_FORMATS);
    } else return { error: `Unknown argument ${JSON.stringify(a)}.` };
  }
  if (f.preset) {
    const wanted = EXPORT_PRESET_FORMAT[f.preset];
    if (f.format && f.format !== wanted) {
      return { error: `--for ${f.preset} writes ${wanted}, not --format ${f.format}.`, code: 'profile_flag_conflict' };
    }
    f.format = wanted;
  }
  if (!f.format) return { error: `Pass --for ${PROFILE_PRESETS.join('|')} or --format ${EXPORT_FORMATS.join('|')}.` };
  if (f.into !== undefined && f.format !== 'muse-memory') return { error: '--into updates a Muse memory file; it works only with --format muse-memory.' };
  if ((f.box !== undefined || f.maxChars !== undefined) && f.format !== 'custom-instructions') return { error: '--box and --max-chars size custom-instructions boxes; they work only with --for chatgpt, --for grok or --format custom-instructions.' };
  const names = INSTRUCTION_BOXES[instructionsTarget(f)].map(b => b.name);
  if (f.box !== undefined && !(names as string[]).includes(f.box)) return { error: `--box takes ${names.join(' or ')} for ${instructionsTarget(f) === 'grok' ? 'Grok' : 'ChatGPT'}; got ${JSON.stringify(f.box)}.` };
  return f;
}

/** The product whose boxes a custom-instructions export fills: Grok for --for grok, ChatGPT otherwise (its limits are the lower). */
const instructionsTarget = (f: Pick<ExportFlags, 'preset'>): 'chatgpt' | 'grok' => f.preset === 'grok' ? 'grok' : 'chatgpt';

/**
 * Writes the file whole or not at all: a temporary file only this call creates (random name, exclusive, 0600) is renamed
 * over it, keeping an existing file's mode (owner-only when it holds private facts). Refuses, writing nothing, when the
 * file changed after it was read.
 */
function writeWhole(path: string, text: string, before: string, ownerOnly: boolean): void {
  const mode = ownerOnly ? 0o600 : existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, text); fchmodSync(fd, mode); } finally { closeSync(fd); }
    if ((existsSync(path) ? readFileSync(path, 'utf8') : '') !== before) {
      throw opError('invalid_params', `profile export: ${path} changed while the export was writing it; it was left as it is.`, 'Export again.');
    }
    if (text.includes('\uFFFD') && fileNotUtf8(path)) {
      throw opError('invalid_params', `profile export: ${path} is not UTF-8 text (often a Windows-1252 or Latin-1 save), so it was left as it is: rewriting it would lose the letters gbrain cannot read.`,
        'Save the file as UTF-8 in your editor, then export again.');
    }
    renameSync(tmp, path);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** The file a path names, following symlinks to their target even when that target does not exist yet. */
function destination(path: string): string {
  let at = resolve(path);
  try {
    for (let hop = 0; hop < 40; hop++) {
      if (existsSync(at)) return realpathSync(at);
      if (!lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return at;
      const parent = dirname(at);
      at = resolve(existsSync(parent) ? realpathSync(parent) : parent, readlinkSync(at));
    }
  } catch (e) {
    throw opError('invalid_params', `profile export: cannot resolve ${path} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); nothing was written.`, 'Pass the path of your Memory.md.');
  }
  throw opError('invalid_params', `profile export: ${path} is a symlink loop; nothing was written.`, 'Pass the path of your Memory.md.');
}

export async function runProfileExport(args: string[], call: ImportCall): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) { console.log(EXPORT_HELP); return; }
  const f = parseExportArgs(args);
  if ('error' in f) throw argRefusal(f, 'gbrain profile export --help');
  const block = (await call('context_pack', { profile: true })).profile as ProfileBlock | undefined;
  if (!block) throw opError('unavailable', 'The brain did not return a profile: it may predate context_pack {profile: true}; nothing was exported.', 'Upgrade the brain with gbrain upgrade.');
  if (!block.entity) throw opError('profile_entity_not_self', 'profile export: this credential has no profile (it speaks for no member and is not the brain owner); nothing was exported.',
    'Export from the brain owner\'s CLI or a member credential.');
  const include = new Set(f.include ?? []);
  const readable = new Set([...block.constraints, ...block.facets, ...block.preferences].map(x => x.fact_id));
  const unknown = [...include].filter(id => !readable.has(id));
  if (unknown.length) {
    throw opError('invalid_params', `profile export: --include names fact id(s) ${unknown.join(', ')}, which are not in the profile this credential reads; nothing was exported.`,
      'Run the export with --preview to list the private facts you can add by id.');
  }
  const { facts: selected, private_left_out, left_out } = selectFacts(block, f.includePrivate, { include, facets: f.facets });
  const facts = selected.map(fact => ({ ...fact, claim: replaceSignedStorageLinks(fact.claim) }));
  const boxes: InstructionsExport | null = f.format === 'custom-instructions' ? renderCustomInstructions(facts, instructionsTarget(f), f.maxChars) : null;
  const shown = boxes ? boxes.boxes.filter(b => f.box === undefined || b.name === f.box) : null;
  const sent = shown ? facts.filter(x => shown.some(b => b.fact_ids.includes(x.fact_id))) : facts;
  const omitted = shown ? shown.flatMap(b => b.omitted) : [];
  const privateIncluded = sent.filter(x => x.visibility === 'private').length;
  const withheld = block.withheld ?? 0;
  const sentIds = new Set(sent.map(x => x.fact_id));
  const cut = selected.filter(x => sentIds.has(x.fact_id) && x.claim.length >= PROFILE_CLAIM_CAP).length;
  const text = f.format === 'memory-text' ? renderMemoryText(facts) : f.format === 'markdown' ? renderMarkdown(block, facts)
    : f.format === 'muse-memory' ? renderMuseBlock(facts) : shown!.map(b => b.text).join('\n\n');
  const into = f.into === undefined || f.preview ? undefined : destination(f.into);
  if (into && block.partial) {
    throw opError('unavailable', `profile export: the brain returned an incomplete profile (too many facts on your page, or a failed read), so ${into} was left as it is rather than replace its GBrain block with part of your profile.`,
      'Export again later, or print the export without --into and copy what you need.');
  }
  if (into) {
    let existing = '';
    if (existsSync(into)) {
      try { existing = readFileSync(into, 'utf8'); } catch (e) {
        throw opError('invalid_params', `profile export: cannot read ${into} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); nothing was written.`, 'Pass the path of your Memory.md.');
      }
    }
    writeWhole(into, mergeMuseBlock(existing, text), existing, privateIncluded > 0);
  }
  if (privateIncluded) console.error(`Warning: ${privateIncluded} private fact(s) included. This text is outside gbrain's access control: anyone or any assistant that reads it reads them.`);
  if (private_left_out) console.error(`${private_left_out} private fact(s) left out (fact ${left_out.map(x => x.fact_id).join(', ')}); --include <fact id> adds one, --include-private adds them all.`);
  if (omitted.length) console.error(`${omitted.length} fact(s) left out to fit the box limit (fact ${omitted.join(', ')}); --max-chars raises it (ChatGPT Plus and Pro take 5000), --facets narrows what goes in.`);
  if (withheld) console.error(`Warning: ${withheld} fact(s) this credential cannot read were not exported, even with --include-private; export from the brain owner's CLI or a credential bound to you to include them.`);
  if (cut) console.error(`Warning: ${cut} fact(s) longer than ${PROFILE_CLAIM_CAP} characters were cut at ${PROFILE_CLAIM_CAP}; gbrain profile shows the same text.`);
  if (block.partial) console.error('Warning: the profile may be incomplete (too many facts on your page, or a failed read); the export may miss facts.');
  if (f.json) {
    await writeJsonDocument(JSON.stringify({ format: f.format, ...(f.preset ? { for: f.preset } : {}), ...(f.preview ? { preview: true } : {}), profile: block.entity.slug,
      exported: sent.length, fact_ids: sent.map(x => x.fact_id), private_included: privateIncluded, private_left_out, private_left_out_ids: left_out.map(x => x.fact_id),
      omitted: { count: omitted.length, fact_ids: omitted }, ...(withheld ? { withheld } : {}), ...(cut ? { cut } : {}), ...(block.partial ? { partial: true } : {}),
      ...(shown ? { boxes: shown } : {}), ...(into ? { into } : { text }) }, null, 2));
    return;
  }
  if (f.preview) { console.log(renderPreview(f, sent, left_out.map(fact => ({ ...fact, claim: replaceSignedStorageLinks(fact.claim) })), omitted, facts, shown)); return; }
  if (into) { console.log(`Wrote ${facts.length} fact(s) into the GBrain block of ${into}.`); return; }
  if (shown && f.box === undefined && shown.length > 1) {
    console.log(shown.map(b => `----- ${b.label} (${b.where}; ${b.chars} of ${b.limit} characters) -----\n${b.text || '(nothing to paste)'}`).join('\n\n'));
    console.error(`Paste each box into the field named above it${shown.length > 1 ? '; --box <name> prints one box alone, ready to copy' : ''}. Guide: docs/guides/profile.md#paste-into-chatgpt-or-grok`);
    return;
  }
  if (shown) {
    if (f.box === undefined) console.error(`${shown[0]!.label} (${shown[0]!.where}; ${shown[0]!.chars} of ${shown[0]!.limit} characters). Guide: docs/guides/profile.md#paste-into-chatgpt-or-grok`);
    process.stdout.write(process.stdout.isTTY ? text + '\n' : text);
    return;
  }
  process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}

/** --preview's list: what would leave, box by box, the private facts left out and the facts that did not fit. Writes nothing. */
function renderPreview(f: ExportFlags, sent: ProfileFact[], leftOut: ProfileFact[], omitted: string[], selected: ProfileFact[], boxes: RenderedBox[] | null): string {
  const row = (x: ProfileFact) => `  fact ${x.fact_id} [${x.facet ?? 'preference'}${x.visibility === 'private' ? ', private' : ''}] ${x.claim.replace(/\s+/g, ' ').slice(0, 120)}`;
  const byId = new Map(selected.map(x => [x.fact_id, x]));
  const out = [`Preview of the ${f.preset ? `${f.preset} (${f.format})` : f.format} export: nothing was written.`];
  if (boxes) for (const b of boxes) out.push('', `${b.label} (${b.where}), ${b.chars} of ${b.limit} characters:`, ...(b.fact_ids.length ? b.fact_ids.map(id => row(byId.get(id)!)) : ['  (empty)']));
  else out.push('', `Going out (${sent.length}):`, ...(sent.length ? sent.map(row) : ['  (nothing)']));
  if (omitted.length) out.push('', `Left out to fit the box limit (${omitted.length}):`, ...omitted.map(id => row(byId.get(id)!)));
  if (leftOut.length) out.push('', `Private, left out (${leftOut.length}); add one with --include <fact id>:`, ...leftOut.map(row));
  return out.join('\n');
}
