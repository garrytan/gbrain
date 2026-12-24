/**
 * The YAML inside one credential file: a short descriptor, the exact value, and gbrain's own `gbrain:` section.
 *
 * Text is kept as the owner saved it. A write replaces whole top-level sections and then proves, by reading the result
 * back, that every other field and every value byte is what it was.
 */
import { isDeepStrictEqual } from 'node:util';
import { CORE_SCHEMA, dump } from 'js-yaml';
import { loadBoundedYaml } from '../data-frontmatter.ts';
import { scanText } from '../secret-scan.ts';
import { maxBytesOf } from './content.ts';
import { hasHidden } from './shown.ts';
import { CREDENTIAL_ID, CREDENTIAL_TYPES, FILE_TYPES, VERSION_ID, type CredentialType } from './types.ts';

export type InvalidReason =
  | 'bad_yaml' | 'unsupported_version' | 'unknown_field' | 'id_mismatch' | 'unsafe_path' | 'settings_unreadable' | 'unsafe_permissions' | 'reserved_path'
  | 'wrong_content' | 'contains_secret' | 'too_large' | 'backup_not_supported' | 'duplicate_id' | 'damaged' | 'machine_key_missing';

export class DocumentError extends Error {
  constructor(readonly reason: InvalidReason, readonly line: number | null = null, readonly field: string | null = null) {
    super(`The credential text is not valid: ${reason}${field ? ` (${field})` : ''}${line === null ? '' : `, line ${line}`}.`);
    this.name = 'DocumentError';
  }
}

export interface CredentialMeta { version_id: string; filename: string | null; size: number; created_at: string; updated_at: string }

export interface Descriptor {
  id: string;
  type: CredentialType;
  /** The native file, for a credential that has one. */
  path: string | null;
  remote: string | null;
  vault: string | null;
  harness: string | null;
  grant: string | null;
  backup: boolean;
  description: string | null;
  mode: number | null;
}

export interface CredentialDocument { text: string; descriptor: Descriptor; value: Buffer | null; meta: CredentialMeta | null }

export const MAX_DESCRIPTOR_BYTES = 4096;
const FIELDS = new Set(['version', 'id', 'type', 'source', 'backup', 'description', 'mode', 'value', 'value_base64', 'gbrain']);
const SOURCE_FIELDS: Record<CredentialType, readonly string[]> = {
  ssh_private_key: ['path'], secret_file: ['path'], rclone_config: ['path', 'remote'], vault_ref: ['vault'], harness_grant: ['harness', 'grant'],
};

interface Section { key: string; text: string; line: number }

/** Top-level sections, each with the comments and blank lines above it. A value's lines are always indented, so column 0 starts a key. */
function sectionsOf(text: string): Section[] {
  const sections: Section[] = [];
  let lead = '';
  let line = 0;
  for (const part of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    line++;
    const key = /^([A-Za-z_][A-Za-z0-9_]*):(?=[ \t\r\n]|$)/.exec(part)?.[1];
    if (key) { sections.push({ key, text: lead + part, line }); lead = ''; }
    else if (/^[ \t\r]|^\n$/.test(part) && sections.length && !lead) sections.at(-1)!.text += part;
    else if (/^#|^\s*$/.test(part)) lead += part;
    else throw new DocumentError('bad_yaml', line);
  }
  if (lead) { if (sections.length) sections.at(-1)!.text += lead; else throw new DocumentError('bad_yaml', 1); }
  return sections;
}

/** Aliases, anchors, tags and merge keys, wherever a YAML node can start. */
const FORBIDDEN_NODE = /^[ \t]*(?:(?:[^\s:#'"]+|"[^"\n]*"|'[^'\n]*'):[ \t]+|-[ \t]+)*(?:[&*!]|<<[ \t]*:)|[{,[][ \t]*(?:[^\s:,{}[\]]+:[ \t]*)?(?:[&*!]|<<[ \t]*:)/m;

const field = (value: unknown, name: string, line: number | null): string => {
  if (typeof value !== 'string' || !value || hasHidden(value)) throw new DocumentError('bad_yaml', line, name);
  return value;
};

export function isSafeFilename(name: string): boolean {
  return name.length > 0 && Buffer.byteLength(name) <= 255 && name !== '.' && name !== '..' && !name.includes('/') && !hasHidden(name);
}

function readMeta(raw: unknown, line: number | null): CredentialMeta {
  const meta = raw as Record<string, unknown>;
  const fail = (): never => { throw new DocumentError('bad_yaml', line, 'gbrain'); };
  if (typeof raw !== 'object' || raw === null || Object.keys(meta).sort().join() !== 'created_at,filename,size,updated_at,version_id') return fail();
  if (typeof meta.version_id !== 'string' || !VERSION_ID.test(meta.version_id) || !Number.isSafeInteger(meta.size) || (meta.size as number) < 0) return fail();
  if (meta.filename !== null && (typeof meta.filename !== 'string' || !isSafeFilename(meta.filename))) return fail();
  for (const at of [meta.created_at, meta.updated_at]) if (typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)) return fail();
  return meta as unknown as CredentialMeta;
}

/** Reads one document. `expectedId` is the file name without its ending. */
export function readDocument(text: string, expectedId: string | null): CredentialDocument {
  const sections = sectionsOf(text);
  const lineOf = (key: string) => sections.find(section => section.key === key)?.line ?? null;
  for (const section of sections) if (!FIELDS.has(section.key)) throw new DocumentError('unknown_field', section.line);
  const isValue = (section: Section) => section.key === 'value' || section.key === 'value_base64';
  const descriptorText = sections.filter(section => !isValue(section) && section.key !== 'gbrain').map(section => section.text).join('');
  if (Buffer.byteLength(descriptorText) > MAX_DESCRIPTOR_BYTES) throw new DocumentError('too_large');
  for (const section of sections) {
    const own = section.text.slice(section.text.search(/^[A-Za-z_]/m));
    if (isValue(section) ? /^[a-z_0-9]+:[ \t]+[&*!]/.test(own) : FORBIDDEN_NODE.test(own)) throw new DocumentError('bad_yaml', section.line);
  }
  let raw: Record<string, unknown>;
  try { raw = loadBoundedYaml(text, { schema: CORE_SCHEMA }) as Record<string, unknown>; }
  catch (error) {
    const at = (error as { mark?: { line?: number } }).mark?.line;
    throw new DocumentError('bad_yaml', typeof at === 'number' ? at + 1 : null);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new DocumentError('bad_yaml', 1);
  if (raw.version !== 1) throw new DocumentError('unsupported_version', lineOf('version'));
  if (typeof raw.id !== 'string' || !CREDENTIAL_ID.test(raw.id) || (expectedId !== null && raw.id !== expectedId)) throw new DocumentError('id_mismatch', lineOf('id'));
  const type = raw.type as CredentialType;
  if (!CREDENTIAL_TYPES.includes(type)) throw new DocumentError('wrong_content', lineOf('type'), 'type');

  const source = (raw.source ?? {}) as Record<string, unknown>;
  const sourceLine = lineOf('source');
  if (typeof source !== 'object' || Array.isArray(source)) throw new DocumentError('bad_yaml', sourceLine, 'source');
  for (const key of Object.keys(source)) if (!SOURCE_FIELDS[type].includes(key)) throw new DocumentError('unknown_field', sourceLine);
  const from = (key: string, required: boolean): string | null => {
    if (source[key] === undefined) { if (required) throw new DocumentError('wrong_content', sourceLine, `source.${key}`); return null; }
    return field(source[key], `source.${key}`, sourceLine);
  };
  const isFile = FILE_TYPES.has(type);
  if (raw.backup !== undefined && typeof raw.backup !== 'boolean') throw new DocumentError('bad_yaml', lineOf('backup'), 'backup');
  if (raw.backup === true && !isFile) throw new DocumentError('backup_not_supported', lineOf('backup'));
  if (raw.mode !== undefined && (typeof raw.mode !== 'string' || !/^0[0-7]{3}$/.test(raw.mode))) throw new DocumentError('bad_yaml', lineOf('mode'), 'mode');
  const description = raw.description === undefined ? null : field(raw.description, 'description', lineOf('description'));
  if (description !== null && description.length > 200) throw new DocumentError('too_large', lineOf('description'), 'description');
  const harness = from('harness', type === 'harness_grant');
  if (harness !== null && harness !== 'openclaw' && harness !== 'hermes') throw new DocumentError('wrong_content', sourceLine, 'source.harness');
  const descriptor: Descriptor = {
    id: raw.id, type, path: from('path', false), remote: from('remote', type === 'rclone_config'),
    vault: from('vault', type === 'vault_ref'), harness, grant: from('grant', type === 'harness_grant'),
    backup: raw.backup !== false && isFile, description, mode: raw.mode === undefined ? null : parseInt(raw.mode as string, 8),
  };
  if (scanText(descriptorText).length > 0) throw new DocumentError('contains_secret');

  const has = (key: string) => raw[key] !== undefined;
  const valueLine = lineOf('value') ?? lineOf('value_base64');
  if (has('value') && has('value_base64') || !isFile && (has('value') || has('value_base64'))) throw new DocumentError('wrong_content', valueLine, 'value');
  let value: Buffer | null = null;
  if (has('value')) {
    if (typeof raw.value !== 'string') throw new DocumentError('wrong_content', valueLine, 'value');
    value = Buffer.from(raw.value, 'utf8');
  } else if (has('value_base64')) {
    if (typeof raw.value_base64 !== 'string') throw new DocumentError('wrong_content', valueLine, 'value_base64');
    value = Buffer.from(raw.value_base64, 'base64');
    if (value.toString('base64') !== raw.value_base64) throw new DocumentError('wrong_content', valueLine, 'value_base64');
  }
  if (value && (value.length === 0 || value.length > maxBytesOf(type))) throw new DocumentError(value.length ? 'too_large' : 'wrong_content', valueLine, 'value');
  return { text, descriptor, value, meta: has('gbrain') ? readMeta(raw.gbrain, lineOf('gbrain')) : null };
}

/** The value as readable YAML when that gives back the same bytes and is no larger; otherwise encoded on one line. */
export function renderValue(bytes: Buffer): string {
  const base64 = bytes.toString('base64');
  // Without quotes YAML would read some of these as a number, a yes or no, or nothing at all.
  const encoded = `value_base64: ${/^(?:\+?\d|(?:null|true|false)$)/i.test(base64) ? `"${base64}"` : base64}\n`;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || /[\r\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff]/.test(text)) return encoded;
  const body = text.replace(/\n+$/, '');
  const trailing = text.length - body.length;
  if (!body) return encoded;
  const readable = `value: |${/^[ \n]/.test(text) ? '2' : ''}${trailing === 0 ? '-' : trailing === 1 ? '' : '+'}\n`
    + `${body.split('\n').map(line => line ? `  ${line}` : '').join('\n')}${'\n'.repeat(Math.max(1, trailing))}`;
  if (Buffer.byteLength(readable) > encoded.length) return encoded;
  try { if ((loadBoundedYaml(readable, { schema: CORE_SCHEMA }) as { value: unknown }).value === text) return readable; } catch { /* silent-read-ok: text that YAML can't give back exactly is stored as base64 below */ }
  return encoded;
}

const scalar = (value: unknown): string => dump(value, { schema: CORE_SCHEMA, lineWidth: -1, forceQuotes: typeof value === 'string' && /^\d/.test(value) }).trimEnd();

export type SectionChange = Partial<Record<'mode' | 'value' | 'gbrain' | 'backup' | 'description', string>>;

/** Replaces the named sections, or adds them at the end, and leaves the rest of the text alone. */
function replaceSections(text: string, changes: SectionChange): string {
  const pending = { ...changes };
  const slot = (key: string) => (key === 'value_base64' ? 'value' : key) as keyof SectionChange;
  const out: string[] = [];
  for (const section of sectionsOf(text.endsWith('\n') ? text : `${text}\n`)) {
    const key = slot(section.key);
    if (!(key in changes)) { out.push(section.text); continue; }
    if (key === 'gbrain') continue;
    out.push(section.text.slice(0, section.text.search(/^[A-Za-z_]/m)) + (pending[key] ?? ''));
    delete pending[key];
  }
  const { gbrain, ...others } = pending;
  return [...out, ...Object.values(others), gbrain ?? ''].join('');
}

const metaSection = (meta: CredentialMeta): string =>
  `gbrain:\n  version_id: ${meta.version_id}\n  filename: ${meta.filename === null ? 'null' : JSON.stringify(meta.filename)}\n  size: ${meta.size}\n  created_at: "${meta.created_at}"\n  updated_at: "${meta.updated_at}"\n`;

/** The text before and after the value, which gbrain always writes itself, so the three parts give back the exact text. */
export function aroundValue(text: string): { before: string; after: string } {
  let before = '';
  const sections = sectionsOf(text);
  for (const [index, section] of sections.entries()) {
    if (section.key === 'value' || section.key === 'value_base64') return { before: before + section.text.slice(0, section.text.search(/^[A-Za-z_]/m)), after: sections.slice(index + 1).map(item => item.text).join('') };
    before += section.text;
  }
  return { before, after: '' };
}

/** The text for an editor: without gbrain's own section, and without the value when that belongs to a native file. */
export const textToEdit = ({ text, descriptor }: CredentialDocument, /** Something else keeps it out of backups, so the text says that too. */ keptOut: boolean): string => replaceSections(text, { gbrain: '', ...(descriptor.path === null ? {} : { value: '' }), ...(keptOut && descriptor.backup ? { backup: 'backup: false\n' } : {}) });

/** The document as it will be stored, with its value and its own section written fresh. Throws unless it reads back exactly. */
export function finishDocument(text: string, change: { value?: Buffer; mode?: number | null }, meta: CredentialMeta): CredentialDocument {
  const before = readDocument(text, null);
  const value = change.value ?? before.value;
  const next = readDocument(replaceSections(text, {
    ...(value ? { value: renderValue(value) } : {}),
    ...(change.mode !== undefined && change.mode !== null ? { mode: `mode: "${modeText(change.mode)}"\n` } : {}),
    gbrain: metaSection(meta),
  }), before.descriptor.id);
  const mode = change.mode ?? before.descriptor.mode;
  if (!isDeepStrictEqual(next.descriptor, { ...before.descriptor, mode }) || !isDeepStrictEqual(next.meta, meta)
    || (value === null ? next.value !== null : !next.value?.equals(value)) || meta.size !== (value?.length ?? 0)) {
    throw new DocumentError('wrong_content', null, 'value');
  }
  return next;
}

export const modeText = (mode: number): string => (mode & 0o777).toString(8).padStart(4, '0');

/** A new document for a credential stored from a command. */
export function newDocumentText(input: { id: string; type: CredentialType; remote: string | null; path: string | null }): string {
  const source = [input.path === null ? null : `  path: ${scalar(input.path)}`, input.remote === null ? null : `  remote: ${scalar(input.remote)}`].filter(Boolean);
  return `version: 1\nid: ${scalar(input.id)}\ntype: ${input.type}\n${source.length ? `source:\n${source.join('\n')}\n` : ''}`;
}
