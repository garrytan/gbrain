/**
 * creds/onepassword: keys from one 1Password vault into GBrain's saved keys, and the ones the owner picked also back.
 *
 * An item comes in when it has the tag `gbrain/<service>` (or `gbrain/<service>/<account>`) and is an API credential or a
 * password. 1Password is where such a key is changed; GBrain holds a copy, marked with its item (`meta.onepassword`).
 *
 *   - The sync changes and removes only copies with that mark. A key someone set by hand stays, and is reported.
 *   - A changed key is tried at its provider first. One that is refused, or can't be tried because the provider is down,
 *     leaves the key before it in use.
 *   - A copy is taken out of use only after the whole list was read and its item is gone or has lost its tag. It is then
 *     kept for 30 days. Any failure, and a vault that suddenly looks empty, changes nothing.
 *   - Cards, logins, notes and 1Password's own tokens never come in, whatever their tag.
 *   - Nothing goes to 1Password except the keys the owner picked by name (`sends`). A key that is set here loses its mark,
 *     and that is how the sync knows that it was changed here. Changed on both sides, or changed here and gone there: both
 *     stay as they are until the owner says which one counts. A key removed here is archived there.
 *
 * Everything returned, written to the state file or thrown has names only, never a value or the token.
 */
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ALL_SAVED_KEY_PROVIDERS, isProviderKeyId } from '../ai/saved-provider-keys.ts';
import { MAX_KEY_FILE_BYTES, readPrivateKeyFile, type KeyFileProblem } from '../custody/key-file.ts';
import { CredentialError, isCredentialError } from './errors.ts';
import { checkKey, type KeyCheck } from './key-check.ts';
import { connectOnePassword, MOST_AT_ONCE, onePasswordFailure, onePasswordWriteFailure, WriteRefused, type OnePasswordClient, type OnePasswordConnect, type OnePasswordItem, type Written } from './onepassword-client.ts';
import { serverAddress, serverInEnv } from './onepassword-server.ts';
import { askedSince, askedToday, BLANK, noteAsked, readSyncState, statePath, trimAsked, writeState, type Looked, type SyncError } from './onepassword-state.ts';
import { OAUTH_MANAGED_PROVIDERS, PROVIDER_SLUG_RE, redactCredentialText, splitCredentialId, validateSecretValue } from './redact.ts';
import { credentialId, grantGeneration, type CredentialEntry, type FileVaultBackend, type OnePasswordConnection, type OnePasswordGone, type OnePasswordSeen, type OnePasswordSent } from './vault.ts';
import { removeStoppedWrites } from './vault-custody.ts';

/** A name of its own: people have saved 1Password tokens for their scripts as `onepassword`, and those stay ordinary keys. */
export const ONEPASSWORD_PROVIDER = 'onepassword-sync';
export const CONNECTION_ID = `${ONEPASSWORD_PROVIDER}:default`;
const HOUR = 3_600_000, DAY = 24 * HOUR;
export const SYNC_EVERY_MS = HOUR;
const LONGEST_WAIT_MS = 6 * HOUR;
/** Without a sync that went through for this long, something is wrong: nothing runs it, or it keeps failing. */
const STALE_MS = 3 * HOUR;
export const KEEP_REMOVED_MS = 30 * DAY;
/** 1Password's times have whole seconds, and two edits can share one. An item read this soon after its edit is read once more. */
const SETTLED_MS = 60_000;
/** No write to 1Password begins later than this in a sync. After two minutes another sync may start, and the two could make the same item. */
const WRITE_WITHIN_MS = 45_000;
/** Nor is another batch of items opened later than this. */
const OPEN_WITHIN_MS = 60_000;
/**
 * 1Password's smallest limit is 1,000 requests a day, for the whole account and every program that uses it, and GBrain
 * can't see what is left. So it keeps to a part of that: many items at once only until it has used MANY_UNTIL in 24 hours,
 * and the hourly sync only until HOURLY_UNTIL. Each opened item counts as one more, because 1Password doesn't say whether 50 in one
 * request count as 1 or as 50. A few items go through in every sync, so that one changed key never waits for a big job.
 */
const MANY_UNTIL = 400, HOURLY_UNTIL = 600, ALWAYS = 10;
/** 1Password allows 100 an hour for most accounts. */
const WRITES_AN_HOUR = 80;
/**
 * A 1Password Connect server answers from its own copy, which can be behind for a while, such as after a restart. So an
 * item it no longer lists is gone only when it is still missing after this long, and one older than before waits as long.
 */
const MISSING_FOR_MS = 10 * 60_000;
/** An item that gave no key is tried again after 1, 2, 4 hours and so on, up to this. A service that is down comes back sooner than a refused key starts to work. */
const LONGEST_RETRY_MS = (skip: string | undefined): number => skip === 'refused' ? DAY : LONGEST_WAIT_MS;
const retryAt = ({ read_at, skip, tries = 1 }: OnePasswordSeen): number => Date.parse(read_at) + Math.min(HOUR * 2 ** Math.min(tries - 1, 10), LONGEST_RETRY_MS(skip));

export interface OnePasswordDeps {
  vault: FileVaultBackend;
  connect?: OnePasswordConnect;
  check?: (provider: string, key: string) => Promise<KeyCheck>;
  now?: () => number;
  env?: Record<string, string | undefined>;
}

type State = 'new' | 'changed' | 'unchanged' | 'removed' | 'conflict' | 'skipped' | 'waiting' | 'sent' | 'archived';
type Reason =
  | 'tag_without_name' | 'tag_unreadable' | 'tag_typo' | 'tag_reserved' | 'tag_several' | 'wrong_type' | 'service_account_token' | 'recovery_key' | 'value_empty' | 'value_unusable' | 'refused'
  | 'provider_unreachable' | 'not_given' | 'set_by_hand' | 'two_items' | 'removed_here' | 'item_gone' | 'tag_gone' | 'tag_changed' | 'not_tried' | 'unclear'
  | 'differ' | 'gone_there' | 'keep_again' | 'to_compare' | 'not_sent' | 'read_only' | 'cannot_edit' | 'never_sent' | 'paused' | 'other_vault' | 'not_listed' | 'stays_there';
export interface OnePasswordRow {
  /** Null: a key from here that has no item yet. */
  item_id: string | null;
  /** The item's name in 1Password. */
  title: string;
  /** The key's name in GBrain, when the tag gives one. */
  id: string | null;
  state: State;
  reason: Reason | null;
  message: string | null;
  /** The nearest service GBrain knows, for a tag that looks mistyped. */
  did_you_mean: string | null;
  /** GBrain itself calls this service with the key. Other keys are kept for programs that read them here. */
  used_by_gbrain: boolean;
}

// ── Tags ─────────────────────────────────────────────────────────────────────

const KNOWN = ALL_SAVED_KEY_PROVIDERS.map(p => p.provider);
const nameOf = (provider: string): string => ALL_SAVED_KEY_PROVIDERS.find(p => p.provider === provider)?.name ?? provider;
export const VALID_ACCOUNT = /^[a-z0-9._@+-]{1,128}$/;
/** `aside` is the payment browser's, which the dashboard connects. 1Password's own tokens never come in. */
export const neverGiven = (provider: string): boolean => Object.hasOwn(OAUTH_MANAGED_PROVIDERS, provider) || provider === 'aside' || provider === 'onepassword';

/** How many letters have to be added, dropped, changed or swapped with their neighbour. */
function typos(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? rows[i - 2]![j - 2]! + 1 : Infinity;
      row.push(Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), swapped));
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}
const nearest = (name: string): string | null => KNOWN.find(known => typos(name, known) <= (known.length > 4 ? 2 : 1)) ?? null;

type Claim = { id: string } | { skip: Reason; written?: string; near?: string };
/** What an item's tags ask for. Null: no tag for GBrain. Capitals and spaces around the parts don't matter. */
export function claimOf(tags: readonly string[]): Claim | null {
  const ids = new Set<string>();
  let unclear: Claim | null = null;
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase();
    if (!/^gbrain($|[/:._\s-])/.test(tag)) continue;
    const [first, provider, account, more] = tag.split('/').map(part => part.trim());
    if (tag === 'gbrain' || tag === 'gbrain/') { unclear ??= { skip: 'tag_without_name' }; continue; }
    if (first !== 'gbrain' || more !== undefined || !PROVIDER_SLUG_RE.test(provider ?? '') || (account !== undefined && !VALID_ACCOUNT.test(account))) { unclear = { skip: 'tag_unreadable' }; continue; }
    if (neverGiven(provider!)) { unclear = { skip: 'tag_reserved', written: provider! }; continue; }
    const near = account === undefined && !KNOWN.includes(provider!) ? nearest(provider!) : null;
    if (near) { unclear = { skip: 'tag_typo', written: provider!, near }; continue; }
    ids.add(credentialId(provider!, account ?? 'default'));
  }
  return ids.size > 1 ? { skip: 'tag_several' } : ids.size === 1 ? { id: [...ids][0]! } : unclear;
}

/** The built-in field a key is in, for the only two types that come in. */
const VALUE_FIELD: Readonly<Record<string, string>> = { ApiCredentials: 'credential', Password: 'password' };
const SERVICE_ACCOUNT_TOKEN = /ops_[A-Za-z0-9+/=_-]{20,}/, JWT = /\bey[A-Za-z0-9_-]+\.(ey[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+/g;
/** A service account's token, or the one of a Connect server, which names 1Password in the part anyone can read. */
const isOwnToken = (text: string): boolean => SERVICE_ACCOUNT_TOKEN.test(text) || [...text.matchAll(JWT)].some(([, says]) => /1password/i.test(Buffer.from(says!, 'base64url').toString('utf8')));
/** How a backup of the encrypted credentials begins (custody/envelope.ts), and a whole `gbrain backup` (backup/archive.ts). */
const BACKUP_STARTS = ['age-encryption.org/v1', 'GBRAIN-BACKUP-1'];
/** As they are, or as the Base64 text that a field can hold. */
const BACKUP_MARKS = BACKUP_STARTS.flatMap(start => [start, Buffer.from(start).toString('base64').replace(/=+$/, '')]);
/** A recovery key of `gbrain custody`, or a backup that it opens. Together they open every saved key, so neither is ever a key to use. */
const opensTheVault = (text: string): boolean => /AGE-SECRET-KEY-PQ-1[A-Z0-9]/i.test(text) || BACKUP_MARKS.some(mark => text.includes(mark));
/** An item that can hold a key, going by what the list shows. */
const holdsKey = (item: OnePasswordItem): boolean => Object.hasOwn(VALUE_FIELD, item.category) && !/^service account auth token/i.test(item.title.trim());
const asksFor = (item: OnePasswordItem, id: string): boolean => { const claim = claimOf(item.tags); return !!claim && 'id' in claim && claim.id === id; };
/** The tag that gives this name back. A name that looks like a mistyped service needs its full form. */
export function tagOf(id: string): string {
  const { provider, account } = splitCredentialId(id), short = `gbrain/${provider}`;
  return account === 'default' && asksFor({ tags: [short] } as OnePasswordItem, id) ? short : `${short}/${account}`;
}

// ── What a sync would do ─────────────────────────────────────────────────────

const isCopyOf = (entry: CredentialEntry | undefined, vaultId: string): boolean => entry?.meta.onepassword?.vault_id === vaultId && !entry.meta.onepassword_removed;
/** A key that came from a vault that isn't connected any more. It stays in use, and follows an item here once both have the same key or the owner has chosen. */
const isMoved = (entry: CredentialEntry | undefined, vaultId: string): boolean => !!entry?.meta.onepassword && !isCopyOf(entry, vaultId) && !entry.meta.onepassword_removed;
/** What must not show up in a title: the token, wherever it is, and every saved key. */
function savedSecrets(entries: Readonly<Record<string, CredentialEntry>>): string[] {
  const saved = Object.values(entries).flatMap(entry => entry.secret.token ? [entry.secret.token] : []), file = connectionIn(entries)?.vault.token_file;
  const own = file === undefined ? null : tokenIn(file, connectionIn(entries)?.server !== null);
  return own && 'token' in own ? [...saved, own.token] : saved;
}

interface Step { item: OnePasswordItem; id: string | null; do: 'skip' | 'conflict' | 'same' | 'read' | 'ours'; reason?: Reason; written?: string; near?: string }
interface Plan { steps: Step[]; withdrawn: Array<{ entry: CredentialEntry; title: string | null; because: Exclude<OnePasswordGone, 'replaced'> }> }

/** Compares the whole list with what is saved. It decides everything that can be decided without reading a secret. `due`: an item that is to be tried again later than this isn't read. `unsure`: items that may only be missing from the list for a moment. */
function planOf(entries: Readonly<Record<string, CredentialEntry>>, { vault_id, items: seen, sends = {} }: OnePasswordConnection, items: readonly OnePasswordItem[], choice?: Choice, due = Infinity, unsure: ReadonlySet<string> = new Set()): Plan {
  const claims = new Map(items.map(item => [item.id, claimOf(item.tags)] as const));
  const claimants = new Map<string, string[]>();
  for (const item of items) {
    const claim = claims.get(item.id);
    if (claim && 'id' in claim && VALUE_FIELD[item.category]) claimants.set(claim.id, [...claimants.get(claim.id) ?? [], item.id]);
  }
  const withdrawn = Object.values(entries).filter(entry => isCopyOf(entry, vault_id)).flatMap((entry): Plan['withdrawn'] => {
    const item = items.find(i => i.id === entry.meta.onepassword!.item_id);
    if (!item) return unsure.has(entry.meta.onepassword!.item_id) && !claimants.has(entry.id) ? [] : [{ entry, title: entry.meta.label ?? null, because: 'item_gone' }];
    const claim = claims.get(item.id);
    if (!claim) return [{ entry, title: item.title, because: 'tag_gone' }];
    return 'id' in claim && claim.id !== entry.id ? [{ entry, title: item.title, because: 'tag_changed' }] : []; // a tag nobody can read isn't a withdrawal
  });
  const leaving = new Set(withdrawn.map(({ entry }) => entry.id));
  const steps = items.flatMap((item): Step[] => {
    const claim = claims.get(item.id);
    if (!claim) return [];
    if ('skip' in claim) return [{ item, id: null, do: 'skip', reason: claim.skip, written: claim.written, near: claim.near }];
    const { id } = claim;
    if (!Object.hasOwn(VALUE_FIELD, item.category)) return [{ item, id, do: 'skip', reason: 'wrong_type' }];
    if (/^service account auth token/i.test(item.title.trim())) return [{ item, id, do: 'skip', reason: 'service_account_token' }];
    const held = entries[id], rivals = claimants.get(id)!;
    const picked = Object.hasOwn(sends, id) ? sends[id]! : null;
    if (held && picked && !isCopyOf(held, vault_id)) { // changed here, or not in 1Password yet: `outgoing` decides, for one item
      const own = picked.item_id === null || picked.item_id === item.id ? null : claims.get(picked.item_id);
      return [rivals.length > 1 && picked.item_id !== item.id || (own && ('skip' in own || own.id === id)) ? { item, id, do: 'conflict', reason: 'two_items' } : { item, id, do: 'ours' }];
    }
    if (held && !isCopyOf(held, vault_id)) return [isMoved(held, vault_id) && rivals.length === 1 ? { item, id, do: 'ours' } : { item, id, do: 'conflict', reason: isMoved(held, vault_id) ? 'two_items' : 'set_by_hand' }];
    const holder = held?.meta.onepassword!.item_id;
    if (holder !== item.id && (rivals.length > 1 || (held && !leaving.has(id)))) return [{ item, id, do: 'conflict', reason: 'two_items' }];
    const last = Object.hasOwn(seen, item.id) ? seen[item.id]! : undefined, same = last?.changed === item.updated_at;
    if (!held && picked?.item_id === item.id && choiceFor(choice, entries, id) === 'gbrain') return [{ item, id, do: 'ours' }];
    if (same && !held && last!.id === id) return [picked?.item_id === item.id && !last!.skip ? { item, id, do: 'ours' } : { item, id, do: 'conflict', reason: 'removed_here' }];
    if (same && last!.again && last!.skip && due < retryAt(last!)) return [{ item, id, do: 'skip', reason: last!.skip as Reason }];
    const settled = same && !last!.again && Date.parse(last!.read_at) - Date.parse(last!.changed) >= SETTLED_MS;
    if (settled && last!.skip) return [{ item, id, do: 'skip', reason: last!.skip as Reason }];
    return [{ item, id, do: settled && holder === item.id ? 'same' : 'read' }];
  });
  return { steps, withdrawn };
}

/** What the item's own "type" field says about the key. Null: it says nothing, so a key that is saved here already stays what it is. */
type Kind = 'api_key' | 'bearer' | null;
/** What reading one item gave. */
type Read = { value: string; kind: Kind; check: KeyCheck | 'same' } | { skip: Reason; again?: true };

function valueOf(item: OnePasswordItem, fields: ReadonlyArray<{ id: string; value: string }>, token: string): { value: string; kind: Kind } | { skip: Reason } {
  if (fields.some(field => isOwnToken(field.value) || field.value.includes(token))) return { skip: 'service_account_token' };
  if (fields.some(field => opensTheVault(field.value))) return { skip: 'recovery_key' };
  const value = fields.find(field => field.id === VALUE_FIELD[item.category])?.value.trim() ?? '';
  if (value === '') return { skip: 'value_empty' };
  try { validateSecretValue(value, 'env', 'value'); } catch { return { skip: 'value_unusable' }; } // silent-read-ok: reported as the reason the item is skipped
  const type = fields.find(field => field.id === 'type')?.value.trim();
  return { value, kind: !type ? null : /bearer/i.test(type) ? 'bearer' : 'api_key' };
}

// ── What people read ─────────────────────────────────────────────────────────

const clean = (text: string, secrets: readonly string[]): string => redactCredentialText(text.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim(), secrets).slice(0, 120);

function explain(reason: Reason, { id, written, near, kept }: { id: string | null; written?: string; near?: string; kept: boolean }): string {
  const service = nameOf(splitCredentialId(id ?? '').provider);
  const text = ({
    tag_without_name: 'Its tag says only "gbrain". Add the service, such as gbrain/openai.',
    tag_unreadable: 'GBrain can\'t read its tag. It has to look like gbrain/openai, or gbrain/openai/work for a second key.',
    tag_typo: `GBrain knows no service called "${written}". Did you mean gbrain/${near}? If "${written}" is right, write gbrain/${written}/default.`,
    tag_reserved: written === 'google' ? '"google" is for signing in with Google, which isn\'t done with a key. For Gemini, write gbrain/gemini.' : `GBrain keeps the name "${written}" for itself. Use another one.`,
    tag_several: 'It has more than one gbrain/ tag. One item gives one key: keep one of them, and make another item for the other.',
    wrong_type: 'Only an API Credential or a Password comes in. Make an API Credential with this key and put the tag on that.',
    service_account_token: 'It holds one of 1Password\'s own tokens, such as a service account\'s. Those never come in.',
    recovery_key: 'It holds the recovery key of GBrain\'s encrypted credentials, or a backup of them. Those never come in, whatever the tag.',
    value_empty: 'The field for the key is empty.',
    value_unusable: 'The key has a line break or another invisible character in it. Paste it again.',
    refused: `${service} doesn't accept this key. Check it in 1Password, or make a new one at ${service}.`,
    provider_unreachable: `${service} can't be reached to try this key. GBrain tries again by itself.`,
    not_given: '1Password didn\'t hand this item over just now. GBrain tries again by itself.',
    set_by_hand: `GBrain already has a ${id} that didn't come from this vault, and leaves it alone. To use the one in 1Password, remove it: gbrain creds remove ${id}`,
    two_items: `Another item already stands for this key. Give one of them a tag of its own, such as gbrain/${splitCredentialId(id ?? '').provider}/work, or take the tag off the other.`,
    removed_here: 'You removed this key in GBrain, so it stays out. To bring it in again, change something in the item in 1Password.',
    item_gone: 'The item is gone from the vault.',
    tag_gone: 'The item no longer has a tag for GBrain.',
    tag_changed: 'The item\'s tag now names another key.',
    not_tried: `Taken over, but not tried: GBrain has no way to check a key for ${service}.`,
    differ: `GBrain and 1Password have different keys for ${id}. Nothing was changed on either side. Say which one counts: gbrain creds 1password keep ${id} --from gbrain, or --from 1password`,
    gone_there: `${id} was changed in GBrain, and its item in 1Password was deleted or lost its tag. Nothing was changed on either side. To make a new item: gbrain creds 1password keep ${id} --from gbrain. To stop using the key here too: --from 1password`,
    keep_again: `Your choice didn't get through just now, so ${id} is still different on the two sides. GBrain doesn't try it again by itself. Choose once more: gbrain creds 1password keep ${id} --from gbrain, or --from 1password`,
    to_compare: 'GBrain and 1Password both have a key with this name. The sync compares them, and asks you if they differ.',
    not_listed: 'The Connect server doesn\'t list this item just now, or still has an older version of it. That happens for a while after a change or a restart. GBrain changes nothing and looks again.',
    stays_there: 'You removed this key in GBrain. Its item stays in 1Password, because a Connect server can only delete for good. GBrain leaves it alone. If you don\'t need it, delete it in 1Password yourself.',
    not_sent: '1Password didn\'t confirm this just now. GBrain looks again at the next sync.',
    read_only: 'The token may only read the vault. To send keys to 1Password, make one with "Read & write" access to the same vault, and connect again with it.',
    cannot_edit: `1Password doesn't let GBrain change this item, because of another field in it. Put the key in there yourself. Or delete the item, and GBrain makes a new one: gbrain creds 1password keep ${id} --from gbrain`,
    never_sent: 'What is saved here now is a login, a key that runs out, one of 1Password\'s own tokens, or the recovery key or a backup of GBrain\'s encrypted credentials. Those never go to 1Password.',
    paused: 'GBrain hasn\'t looked at this one yet, so that 1Password\'s daily limit isn\'t used up. It goes on by itself.',
    other_vault: `This key came from the vault that was connected before, and GBrain goes on using it. Nothing in this vault has its tag. To have it here too: gbrain creds 1password send ${id}`,
    unclear: `Taken over. ${service} neither accepted nor refused it, which can mean that the key is limited to some uses.`,
  } satisfies Record<Reason, string>)[reason];
  return kept ? `${text} Until then GBrain keeps the key it had.` : text;
}

function rowOf(item: { id: string | null; title: string }, id: string | null, state: State, reason: Reason | null, secrets: readonly string[], more: { written?: string; near?: string; kept?: boolean } = {}): OnePasswordRow {
  return {
    item_id: item.id, title: clean(item.title, secrets) || '(no name)', id, state, reason, message: reason && explain(reason, { id, kept: false, ...more }),
    did_you_mean: more.near ? `gbrain/${more.near}` : null, used_by_gbrain: id !== null && isProviderKeyId(id),
  };
}

/** "Waiting" solves itself; "skipped" needs the owner. */
const skippedOr = (reason: Reason): State => reason === 'not_given' || reason === 'provider_unreachable' || reason === 'not_sent' || reason === 'paused' || reason === 'not_listed' ? 'waiting' : 'skipped';
const ORDER: State[] = ['conflict', 'skipped', 'waiting', 'new', 'changed', 'removed', 'sent', 'archived', 'unchanged'];
const sorted = (rows: OnePasswordRow[]): OnePasswordRow[] => rows.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.title.localeCompare(b.title) || (a.item_id ?? '').localeCompare(b.item_id ?? ''));
const countsOf = (rows: readonly OnePasswordRow[]): Record<State, number> => Object.fromEntries(ORDER.map(state => [state, rows.filter(row => row.state === state).length])) as Record<State, number>;

// ── Calls ────────────────────────────────────────────────────────────────────

const iso = (at: number): string => new Date(at).toISOString();
const errorOf = (error: CredentialError, at: number): SyncError => ({ code: error.code, message: error.problem, what_helps: error.fix, at: iso(at) });

/** Three parts with dots between them. */
const SERVER_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** The token in a file that the host keeps, or why there is none. It is read each time, so a new one counts from the next call on. */
function tokenIn(path: string, server = false): { token: string } | { problem: string } {
  let read: Buffer | KeyFileProblem;
  try { read = readPrivateKeyFile(path); } catch (error) { return { problem: `it can't be read (${String((error as NodeJS.ErrnoException).code ?? 'unknown error')})` }; } // silent-read-ok: the caller says it
  if (!Buffer.isBuffer(read)) {
    return { problem: read.problem === 'unsafe_permissions' ? `other users of this computer may open it (mode ${read.mode}; run chmod 600 on it)`
      : { missing: 'there is no such file', not_regular: `it is a link, not an ordinary file, or larger than ${MAX_KEY_FILE_BYTES} bytes`, other_owner: 'it belongs to another user, or this one may not open it' }[read.problem] };
  }
  const token = read.toString('utf8').trim();
  if (server) return SERVER_TOKEN.test(token) ? { token } : { problem: 'it holds no access token of a 1Password Connect server, or something else besides it' };
  return /^ops_[A-Za-z0-9_=.+/-]+$/.test(token) ? { token } : { problem: 'it holds no 1Password service account token, which begins with ops_, or something else besides it. The access token of a Connect server needs its address too: --server <address>' };
}
function tokenFrom(path: string, server = false): string {
  if (!isAbsolute(path)) throw new CredentialError('creds_input_invalid', ' (--token-file takes the whole path of the file, from / on, and never the token)');
  const read = tokenIn(path, server);
  if ('problem' in read) throw new CredentialError('onepassword_token_file', ` (${path}: ${read.problem})`);
  return read.token;
}

interface Connected { entry: CredentialEntry; /** Throws when it should come from a file and can't. */ readonly token: string; /** The address of the owner's own Connect server. Null: 1Password itself, with a service account. */ server: string | null; /** Both come from OP_CONNECT_HOST and OP_CONNECT_TOKEN, which go first wherever they are set. */ from_env: boolean; vault: OnePasswordConnection }
type Env = Record<string, string | undefined>;
/** `env`: for whoever asks 1Password or says how it is asked. */
function connectionIn(entries: Readonly<Record<string, CredentialEntry>>, env: Env = {}): Connected | null {
  const entry = entries[CONNECTION_ID];
  const vault = entry?.meta.onepassword_vault, saved = entry?.secret.token, file = vault?.token_file;
  if (!entry || !vault || !(saved || file)) return null;
  const own = serverInEnv(env), server = own?.server ?? vault.server ?? null;
  return { entry, vault, server, from_env: own !== null, get token() { return own?.token ?? (file === undefined ? saved! : tokenFrom(file, server !== null)); } };
}
function requireConnection(entries: Readonly<Record<string, CredentialEntry>>, env: Env = {}): Connected {
  const found = connectionIn(entries, env);
  if (!found) throw new CredentialError('onepassword_not_connected');
  return found;
}

const envOf = (deps: OnePasswordDeps): Env => deps.env ?? process.env;
/** 1Password's limits don't count for a Connect server, so nothing is noted for one. */
const open = async (deps: OnePasswordDeps, { token, server }: Pick<Connected, 'token' | 'server'>): Promise<OnePasswordClient> => {
  const connect = deps.connect ?? connectOnePassword;
  const safe = async <T>(run: () => Promise<T>): Promise<T> => { try { return await run(); } catch (error) { throw onePasswordFailure(error, token); } };
  const write = async <T>(run: () => Promise<T>): Promise<T> => { try { return await run(); } catch (error) { throw onePasswordWriteFailure(error, token); } };
  const note = (what: Parameters<typeof noteAsked>[1]): void => { if (server === null) noteAsked(deps.vault.path, what, (deps.now ?? Date.now)()); };
  const client = await safe(() => connect(token, () => note({ requests: 1 }), server)), archive = client.archive?.bind(client);
  const changes = async <T>(run: () => Promise<T>): Promise<T> => { note({ writes: 1 }); return await write(run); };
  return {
    vaults: () => safe(() => client.vaults()), items: vault => safe(() => client.items(vault)), fields: (vault, ids) => { note({ items: ids.length }); return safe(() => client.fields(vault, ids)); },
    create: (vault, item) => changes(() => client.create(vault, item)), change: (vault, item, field, value) => changes(() => client.change(vault, item, field, value)), ...(archive ? { archive: (vault, item) => changes(() => archive(vault, item)) } : {}) };
};

const usedToday = (deps: OnePasswordDeps): number => { const { requests, items } = askedToday(deps.vault.path, (deps.now ?? Date.now)()); return requests + items; };
/** What one sync may still open and write. */
interface Room { /** `free`: how many to leave for later in the same sync. */ items(wanted: number, free?: number): number; write(): boolean }
function roomFor(deps: OnePasswordDeps, started: number, server: string | null): Room {
  const clock = deps.now ?? Date.now;
  let opened = 0, written = 0;
  if (server !== null) return { items: wanted => opened > 0 && clock() - started > OPEN_WITHIN_MS ? 0 : (opened += Math.min(wanted, MOST_AT_ONCE), Math.min(wanted, MOST_AT_ONCE)), write: () => true };
  return {
    items: (wanted, free = 0) => {
      const most = opened > 0 && clock() - started > OPEN_WITHIN_MS ? 0 : Math.max(ALWAYS - opened, MANY_UNTIL - usedToday(deps)) - free, now = Math.max(0, Math.min(wanted, most, MOST_AT_ONCE));
      opened += now;
      return now;
    },
    write: () => (written < ALWAYS || usedToday(deps) < MANY_UNTIL) && askedSince(deps.vault.path, clock() - HOUR).writes < WRITES_AN_HOUR && ++written > 0,
  };
}
const passes = (error: unknown): error is CredentialError => isCredentialError(error) && (error.code === 'onepassword_rate_limited' || error.code === 'onepassword_unreachable');
type Opened = Awaited<ReturnType<OnePasswordClient['fields']>>;
/** Opens items batch by batch, as far as there is room. `left`: those not opened now. `failed`: why it ended early, with what came before still good. A failure of the first batch is thrown. */
async function openItems(client: OnePasswordClient, vaultId: string, ids: readonly string[], room: Room, free = 0): Promise<{ got: Opened; left: Set<string>; failed: CredentialError | null }> {
  const got: Opened = new Map(), left = new Set(ids);
  while (left.size > 0) {
    const batch = [...left].slice(0, room.items(left.size, free));
    if (batch.length === 0) break;
    try { for (const [id, answer] of await client.fields(vaultId, batch)) got.set(id, answer); } catch (error) {
      if (left.size === ids.length || !passes(error)) throw error;
      return { got, left, failed: error };
    }
    for (const id of batch) left.delete(id);
  }
  return { got, left, failed: null };
}

/** The whole list of the connected vault, or an error. An empty one is an error while there are copies from it. */
async function look(client: OnePasswordClient, vault: OnePasswordConnection, hasCopies: boolean, vaultIsEmpty: boolean): Promise<{ items: OnePasswordItem[]; name: string }> {
  const found = (await client.vaults()).find(v => v.id === vault.vault_id);
  if (!found) throw new CredentialError('onepassword_vault_missing');
  const items = await client.items(vault.vault_id);
  if (items.length === 0 && found.items > 0) throw new CredentialError('onepassword_unreachable', ' (it says the vault has items, but lists none)');
  if (items.length === 0 && hasCopies && !vaultIsEmpty) throw new CredentialError('onepassword_vault_empty');
  return { items, name: found.name };
}
/**
 * What a Connect server's list can be trusted with. An item that is missing, or older than GBrain has seen it, is `unsure`
 * and left out until that has been so for a while. `missing`: since when, for the next sync.
 */
function trusted(vault: OnePasswordConnection, entries: Readonly<Record<string, CredentialEntry>>, items: readonly OnePasswordItem[], before: Record<string, string> = {}, now: number): { items: OnePasswordItem[]; unsure: Set<string>; missing: Record<string, string> } {
  const known = new Set([...copiesOf(entries, vault.vault_id).map(entry => entry.meta.onepassword!.item_id), ...Object.values(vault.sends ?? {}).flatMap(sent => sent.item_id ?? []), ...Object.keys(vault.items)]);
  for (const item of items) if (!isBehind(vault, item)) known.delete(item.id);
  const missing = Object.fromEntries([...known].map(id => [id, before[id] ?? iso(now)]));
  const unsure = new Set([...known].filter(id => now - Date.parse(missing[id]!) < MISSING_FOR_MS));
  return { missing, unsure, items: items.filter(item => !unsure.has(item.id)) };
}
/** Whether GBrain has seen this item in a newer version. */
const isBehind = ({ items }: OnePasswordConnection, { id, updated_at }: { id: string; updated_at: string }): boolean => Object.hasOwn(items, id) && items[id]!.changed > updated_at;
const hashOf = (key: string): string => createHash('sha256').update(key).digest('hex');
/** Whether this value in 1Password is one that GBrain itself was writing there and heard nothing back about. */
const wroteIt = ({ sends = {}, unconfirmed = {} }: OnePasswordConnection, id: string, value: string): boolean => !!(Object.hasOwn(sends, id) ? sends[id]!.sending : Object.hasOwn(unconfirmed, id) ? unconfirmed[id] : undefined)?.split(' ').includes(hashOf(value));
const pickOf = ({ own }: OnePasswordSent, item_id: string | null, gone = false): OnePasswordSent => ({ item_id, ...(own ? { own } : {}), ...(gone && item_id !== null ? { gone } : {}) });
/** Whether keys here have items in this vault, so that an empty list can't be right. */
const hasItems = (entries: Readonly<Record<string, CredentialEntry>>, vault: OnePasswordConnection): boolean => copiesOf(entries, vault.vault_id).length > 0 || Object.values(vault.sends ?? {}).some(sent => sent.item_id !== null && !sent.gone);
const copiesOf = (entries: Readonly<Record<string, CredentialEntry>>, vaultId: string): CredentialEntry[] => Object.values(entries).filter(entry => isCopyOf(entry, vaultId));

export interface VaultName { id: string; name: string }
/** Several vaults are open to the token and none was named, or none has that name. */
export class VaultChoiceError extends CredentialError {
  constructor(readonly vaults: VaultName[], detail: string) { super('onepassword_vault_choice', detail); }
}

/**
 * Saves the token, or the path of the file it is in, once it opens the wanted vault. No key comes in yet; a new token for
 * the same vault keeps everything. With a file, the list is read with it once before the saved token goes. `move`: the owner
 * goes over to another vault or account. Every key stays in use, and every pick goes on there; the next sync by hand starts it.
 * `address`: of the owner's Connect server, and then the token is one of its access tokens.
 */
export async function connect(deps: OnePasswordDeps, given: string | { file: string }, wanted?: string, move = false, address: string | null = null): Promise<{ vault: VaultName; /** The Connect server it asks. */ server: string | null; replaced: boolean; /** It was another vault until now. */ moved: boolean; /** The token that was saved here is gone from the file with the keys. */ removed_saved_token: boolean; /** It already runs every hour. */ started: boolean }> {
  const { vault } = deps, now = (deps.now ?? Date.now)(), file = typeof given === 'string' ? null : given.file, token = typeof given === 'string' ? given : tokenFrom(given.file, address !== null), server = address === null ? null : serverAddress(address);
  if (address !== null && !server) throw new CredentialError('creds_input_invalid', address === '' ? ' (OP_CONNECT_HOST isn\'t an address such as http://localhost:8080)' : ' (--server takes an address such as http://localhost:8080)');
  if (server && !SERVER_TOKEN.test(token)) throw new CredentialError('onepassword_token_invalid', token.startsWith('ops_') ? ' (this is a service account\'s; a Connect server has access tokens of its own)' : ' (this isn\'t the access token of a Connect server)');
  const client = await open(deps, { token, server }), vaults = (await client.vaults()).map(({ id, name }) => ({ id, name: clean(name, [token]) }));
  if (vaults.length === 0) throw new CredentialError('onepassword_vault_missing', ' (this token opens no vault)');
  const before = connectionIn(await vault.all());
  const asked = wanted?.trim(), stays = before && (!move || vaults.some(v => v.id === before.vault.vault_id));
  const named = asked ? vaults.filter(v => v.id === asked || v.name.toLowerCase() === asked.toLowerCase()) : stays ? vaults.filter(v => v.id === before.vault.vault_id) : vaults;
  if (!asked && stays && named.length === 0) throw new CredentialError('onepassword_vault_other', ` (${clean(before.vault.vault_name, [token])}), and this token doesn't open it`);
  const chosen = named.length === 1 ? named[0]! : named.find(v => v.id === asked);
  if (!chosen) throw new VaultChoiceError(vaults, asked ? named.length > 1 ? ' (several have that name, so use the ID)' : ' (this token opens no vault with that name)' : '');
  if (file !== null) await client.items(chosen.id);
  return await vault.changeEntries(entries => {
    const current = connectionIn(entries);
    const moved = !!current && current.vault.vault_id !== chosen.id;
    if (moved && !move) throw new CredentialError('onepassword_vault_other', ` (${clean(current.vault.vault_name, [token])})`);
    if (!current && entries[CONNECTION_ID]) throw new CredentialError('creds_input_invalid', ` (${CONNECTION_ID} is a key you saved by hand, and connecting would replace it; save it under another name and remove this one first)`);
    const sends = Object.fromEntries(Object.entries(current?.vault.sends ?? {}).filter(([id]) => Object.hasOwn(entries, id)).map(([id, { own }]) => [id, pickOf({ item_id: null, ...(own ? { own } : {}) }, null)]));
    const { token_file: _before, server: _server, ...kept } = moved ? { items: {}, ...(Object.keys(sends).length > 0 ? { sends } : {}) } as Partial<OnePasswordConnection> & Pick<OnePasswordConnection, 'items'> : current?.vault ?? { items: {} };
    const entry: CredentialEntry = {
      id: CONNECTION_ID, provider: ONEPASSWORD_PROVIDER, kind: 'bearer', client_ref: 'byo', secret: file === null ? { token } : {},
      meta: { account: 'default', connected_at: iso(now), onepassword_vault: { ...kept, vault_id: chosen.id, vault_name: chosen.name, ...(server ? { server } : {}), ...(file === null ? {} : { token_file: file }) } },
    };
    if (file !== null) removeStoppedWrites(vault.path); // a killed write can have left the saved token beside the file
    return { set: [entry], result: { vault: chosen, server, replaced: current !== null, moved, removed_saved_token: file !== null && !!current?.entry.secret.token, started: !moved && !!current?.vault.started_at } };
  }).then(done => {
    writeState(vault.path, { ...(done.moved ? BLANK : readSyncState(vault.path)), can_write: null, failures: 0, error: null, next_at: done.started ? iso(now) : null });
    return done;
  });
}

/** Whether the saved token still opens the vault. Changes nothing. */
export async function test(deps: OnePasswordDeps): Promise<{ vault: VaultName; items_in_vault: number }> {
  const connected = requireConnection(await deps.vault.all(), envOf(deps)), { token, vault } = connected;
  const found = (await (await open(deps, connected)).vaults()).find(v => v.id === vault.vault_id);
  if (!found) throw new CredentialError('onepassword_vault_missing');
  return { vault: { id: found.id, name: clean(found.name, [token]) }, items_in_vault: found.items };
}

/** What a sync would do. Names only: it asks 1Password for the list and for no secret. */
export async function preview(deps: OnePasswordDeps): Promise<{ vault: VaultName; items: OnePasswordRow[]; counts: Record<State, number>; /** Items without a tag for GBrain now: a sync doesn't open them, whatever other tags they have. One that had a tag before may have been read then. */ untagged: number }> {
  const entries = await deps.vault.all(), connected = requireConnection(entries, envOf(deps)), { token, server, vault } = connected, secrets = [...savedSecrets(entries), token];
  const { items: listed, name } = await look(await open(deps, connected), vault, hasItems(entries, vault), false);
  const { items, unsure } = server === null ? { items: listed, unsure: undefined } : trusted(vault, entries, listed, readSyncState(deps.vault.path).missing, (deps.now ?? Date.now)());
  const plan = planOf(entries, vault, items, undefined, undefined, unsure), holders = new Map(copiesOf(entries, vault.vault_id).map(entry => [entry.meta.onepassword!.item_id, entry.id]));
  const rows = plan.steps.filter(step => step.do !== 'ours').map(step => {
    const { item, id } = step, last = Object.hasOwn(vault.items, item.id) ? vault.items[item.id]! : undefined;
    const held = holders.has(item.id), again = step.do === 'read' && last?.changed === item.updated_at;
    // Read again only to be sure: nothing in it has changed, as far as the list tells.
    if (again && last!.skip) return rowOf(item, id, skippedOr(last!.skip as Reason), last!.skip as Reason, secrets, { kept: held });
    const state: State = step.do === 'same' || (again && holders.get(item.id) === id) ? 'unchanged' : step.do === 'read' ? holders.get(item.id) === id ? 'changed' : 'new' : step.do === 'skip' ? 'skipped' : 'conflict';
    return rowOf(item, id, state, step.reason ?? null, secrets, { ...step, kept: step.do === 'skip' && held });
  });
  for (const { entry, title, because } of plan.withdrawn) rows.push(rowOf({ id: entry.meta.onepassword!.item_id, title: title ?? entry.id }, entry.id, 'removed', because, secrets));
  rows.push(...unlisted(entries, vault, unsure, items, secrets));
  for (const out of outgoing(entries, vault, items, undefined, unsure)) {
    const state = ({ create: 'sent', update: 'sent', archive: server === null ? 'archived' : 'conflict', compare: 'waiting', gone: 'conflict', never: 'skipped', end: null } as const)[out.do];
    if (state) rows.push(rowOf(out.item ?? { id: null, title: titleOf(out.id, entries[out.id]) }, out.id, state, out.do === 'compare' ? 'to_compare' : out.do === 'gone' ? 'gone_there' : out.do === 'never' ? 'never_sent' : out.do === 'archive' && server !== null ? 'stays_there' : null, secrets));
  }
  rows.push(...leftAlone(entries, vault, items, secrets));
  return { vault: { id: vault.vault_id, name: clean(name, secrets) }, items: sorted(rows), counts: countsOf(rows), untagged: items.filter(item => !claimOf(item.tags)).length };
}

/** The keys whose item the Connect server doesn't list just now. */
const unlisted = (entries: Readonly<Record<string, CredentialEntry>>, { vault_id, sends = {} }: OnePasswordConnection, unsure: ReadonlySet<string> = new Set(), items: readonly OnePasswordItem[], secrets: readonly string[]): OnePasswordRow[] => Object.values(entries).flatMap(entry => {
  const item_id = isCopyOf(entry, vault_id) ? entry.meta.onepassword!.item_id : Object.hasOwn(sends, entry.id) ? sends[entry.id]!.item_id : null;
  return item_id !== null && unsure.has(item_id) && !items.some(item => asksFor(item, entry.id)) ? [rowOf({ id: item_id, title: titleOf(entry.id, entry) }, entry.id, 'waiting', 'not_listed', secrets, { kept: false })] : [];
});
/** The keys from a vault before this one that nothing here stands for. */
const leftAlone = (entries: Readonly<Record<string, CredentialEntry>>, { vault_id, sends = {} }: OnePasswordConnection, items: readonly OnePasswordItem[], secrets: readonly string[]): OnePasswordRow[] => Object.values(entries)
  .filter(entry => isMoved(entry, vault_id) && !Object.hasOwn(sends, entry.id) && !items.some(item => asksFor(item, entry.id)))
  .map(entry => rowOf({ id: null, title: titleOf(entry.id, entry) }, entry.id, 'unchanged', 'other_vault', secrets));

/** A copy that is out of use. Its name says where it was, so that one item can leave several, and one key several that it replaced. */
const keptId = (entry: CredentialEntry, because: OnePasswordGone, now: number): string => `${ONEPASSWORD_PROVIDER}:removed-${entry.meta.onepassword!.item_id}.${entry.id.replace(':', '.')}${because === 'replaced' ? `.${now}` : ''}`.toLowerCase();
function keep(entry: CredentialEntry, because: OnePasswordGone, now: number): CredentialEntry {
  const { use_allowed_at, use_first_at: _first, ...meta } = entry.meta;
  // What the owner decided about its use comes back with it. The permission itself isn't kept: this copy is in no use.
  const off = isProviderKeyId(entry.id) && !use_allowed_at && !meta.use_declined_at ? { use_declined_at: iso(now) } : {};
  return { ...entry, id: keptId(entry, because, now), provider: ONEPASSWORD_PROVIDER, meta: { ...meta, ...off, onepassword_removed: { id: entry.id, removed_at: iso(now), because } } };
}

/** The key from an item, as it is saved here. `before`: the key it follows, whose settings stay. `back`: what was set about it before it went out of use. */
function copyOf(item: OnePasswordItem, id: string, read: Extract<Read, { value: string }>, { before: mine, back, stopped, vaultId, secrets, at }: { before?: CredentialEntry; back?: CredentialEntry['meta']; stopped: boolean; vaultId: string; secrets: readonly string[]; at: string }): CredentialEntry {
  const { use_first_at, last_verified_at: _verified, onepassword_removed: _gone, ...before } = mine?.meta ?? back ?? { connected_at: at } as CredentialEntry['meta'];
  const { provider, account } = splitCredentialId(id);
  return {
    id, provider, kind: read.kind ?? mine?.kind ?? 'api_key', client_ref: 'byo', secret: { token: read.value },
    meta: {
      account, mutating: false, offline_capable: false, ...before, label: clean(item.title, secrets) || id,
      ...(!mine && isProviderKeyId(id) ? stopped ? { use_declined_at: at } : { use_allowed_at: at } : {}),
      // "Use this one first" was said about a key its provider had accepted.
      ...(use_first_at && read.check === 'accepted' ? { use_first_at } : {}),
      verification_status: read.check === 'accepted' ? 'verified' : 'unverified', ...(read.check === 'accepted' ? { last_verified_at: at } : {}),
      onepassword: { vault_id: vaultId, item_id: item.id },
    },
  };
}

/** One save for the whole sync. `reads` has what came from 1Password for the items that had to be read. `unopened`: those that wait for a later sync. They stay as they are, and so does a key that one of them gives now or is to take over. */
function applyPlan(entries: Readonly<Record<string, CredentialEntry>>, connected: Connected, items: readonly OnePasswordItem[], reads: ReadonlyMap<string, Read>, vaultName: string, now: number, choice?: Choice, due?: number, unopened: ReadonlySet<string> = new Set(), unsure?: ReadonlySet<string>) {
  const { vault } = connected, at = iso(now), secrets = [...savedSecrets(entries), connected.token, ...[...reads.values()].flatMap(read => 'value' in read ? [read.value] : [])];
  const plan = planOf(entries, vault, items, choice, due, unsure), set = new Map<string, CredentialEntry>(), remove = new Set<string>(), rows: OnePasswordRow[] = [];
  const seen: Record<string, OnePasswordSeen> = {}, picks = { ...vault.sends }, unconfirmed = { ...vault.unconfirmed };
  const holders = new Map(copiesOf(entries, vault.vault_id).map(entry => [entry.meta.onepassword!.item_id, entry]));
  for (const id of unsure ?? []) if (Object.hasOwn(vault.items, id)) seen[id] = vault.items[id]!;
  rows.push(...unlisted(entries, vault, unsure, items, secrets));
  const given = (waits: boolean) => new Set(plan.steps.filter(step => step.do === 'read' && unopened.has(step.item.id) === waits).map(step => step.id)), later = given(true), sooner = given(false);
  for (const { entry, title, because } of plan.withdrawn) {
    if (later.has(entry.id) || (unopened.has(entry.meta.onepassword!.item_id) && !sooner.has(entry.id))) continue;
    remove.add(entry.id);
    const copy = keep(entry, because, now);
    set.set(copy.id, copy);
    rows.push(rowOf({ id: entry.meta.onepassword!.item_id, title: title ?? entry.id }, entry.id, 'removed', because, secrets));
  }
  for (const step of plan.steps) {
    const { item, id } = step, held = id ? entries[id] : undefined, mine = held?.meta.onepassword?.item_id === item.id ? held : undefined;
    const last = Object.hasOwn(vault.items, item.id) ? vault.items[item.id] : undefined;
    const row = (state: State, reason: Reason | null, kept = false) => rows.push(rowOf(item, id, state, reason, secrets, { ...step, kept }));
    if (step.do === 'ours') { if (last) seen[item.id] = last; continue; }
    if (step.do === 'same') { seen[item.id] = last!; row('unchanged', null); continue; }
    // A conflict forgets what was read, except for a key removed here: that one stays out because it is remembered.
    if (step.do === 'conflict') { if (last && !held && last.id === id) seen[item.id] = last; row('conflict', step.reason!); continue; }
    if (step.do === 'skip') { if (last?.skip) seen[item.id] = last; row(skippedOr(step.reason!), step.reason!, holders.has(item.id)); continue; }
    if (unopened.has(item.id)) { if (last) seen[item.id] = last; row('waiting', 'paused', !!held || holders.has(item.id)); continue; }
    const read = reads.get(item.id) ?? { skip: 'not_given', again: true } as const;
    if (last && 'skip' in read && read.skip === 'not_listed') { seen[item.id] = last; row('waiting', 'not_listed', !!mine); continue; } // what was seen in the newer version stays known
    const mark = { changed: item.updated_at, read_at: at }, tries = last?.again && last.changed === item.updated_at ? (last.tries ?? 1) + 1 : 1;
    if (!('skip' in read) || read.skip !== 'not_given') delete unconfirmed[id!];
    if ('skip' in read) {
      if (!held && read.skip !== 'not_given' && picks[id!]?.sending) picks[id!] = pickOf(picks[id!]!, picks[id!]!.item_id, picks[id!]!.gone); // it was read, and isn't what GBrain wrote
      seen[item.id] = { ...mark, skip: read.skip, ...(read.again ? { again: true, ...(tries > 1 ? { tries } : {}) } : {}), ...(mine ? { id: id! } : {}) }; // with the name of the key it gave before, so that one removed here stays out
      row(skippedOr(read.skip), read.skip, !!mine);
      continue;
    }
    seen[item.id] = { ...mark, id: id! };
    if (!held && wroteIt(vault, id!, read.value)) { // removed here since: `outgoing` archives it, or it stays there when its sending was stopped
      if (picks[id!]) picks[id!] = pickOf(picks[id!]!, item.id); else row('conflict', 'removed_here');
      continue;
    }
    const note = read.check === 'not_tried' || read.check === 'unclear' ? read.check : null;
    if (mine?.secret.token === read.value && (read.kind ?? mine.kind) === mine.kind) { row('unchanged', null); continue; }
    // What the owner last decided about the key with this name goes for the next one too, also when one item takes over from another in this sync.
    const previous = mine ? undefined : [...Object.values(entries), ...set.values()].filter(e => e.meta.onepassword_removed?.id === id)
      .sort((a, b) => b.meta.onepassword_removed!.removed_at.localeCompare(a.meta.onepassword_removed!.removed_at))[0];
    // The same item again, such as after its tag was taken off and put back, also with another item in between: everything the owner set about the key goes on.
    const own = mine ? undefined : Object.values(entries).find(e => e.meta.onepassword_removed?.id === id && e.meta.onepassword_removed.because !== 'replaced' && e.meta.onepassword?.item_id === item.id)?.meta;
    const { use_declined_at: _older, ...back } = own ?? { connected_at: at } as CredentialEntry['meta'];
    set.set(id!, copyOf(item, id!, read, { before: mine, back: back as CredentialEntry['meta'], stopped: !!previous?.meta.use_declined_at, vaultId: vault.vault_id, secrets, at }));
    row(mine ? 'changed' : 'new', note);
  }
  for (const entry of Object.values(entries)) {
    const gone = entry.meta.onepassword_removed;
    if (gone && (now - Date.parse(gone.removed_at) > KEEP_REMOVED_MS || (gone.because !== 'replaced' && set.has(gone.id) && set.get(gone.id)!.meta.onepassword!.item_id === entry.meta.onepassword?.item_id))) remove.add(entry.id);
  }
  // A pick goes with its key: to the item that gives it now, or away when the owner withdrew it in 1Password.
  const sends = Object.fromEntries(Object.entries(picks).flatMap(([id, sent]): Array<[string, OnePasswordSent]> => {
    const now = set.get(id) ?? (remove.has(id) ? undefined : entries[id]);
    return isCopyOf(now, vault.vault_id) ? [[id, pickOf(set.has(id) && entries[id]?.secret.token !== now!.secret.token ? { item_id: null } : sent, now!.meta.onepassword!.item_id)]] : remove.has(id) ? [] : [[id, { ...pickOf(sent, sent.item_id, items.length === 0), ...(sent.sending ? { sending: sent.sending } : {}) }]]; // an empty list gets here only when the owner said so
  }));
  const { sends: _picked, unconfirmed: _stopped, ...as } = vault, next: OnePasswordConnection = { ...as, ...(Object.keys(unconfirmed).length > 0 ? { unconfirmed } : {}), vault_name: clean(vaultName, secrets), started_at: vault.started_at ?? at, items: seen, ...(Object.keys(sends).length > 0 ? { sends } : {}) };
  if (JSON.stringify(next) !== JSON.stringify(vault)) set.set(CONNECTION_ID, { ...connected.entry, meta: { ...connected.entry.meta, onepassword_vault: next } });
  rows.push(...leftAlone(entries, vault, items, secrets));
  return { set: [...set.values()], remove: [...remove].filter(id => !set.has(id)), result: sorted(rows) };
}

// ── To 1Password ─────────────────────────────────────────────────────────────

/** A website login, as the Credentials page saves it, or a token GBrain made for itself. */
const notAKey = (entry: CredentialEntry): boolean => entry.meta.saved_as === 'login' || entry.meta.saved_as === 'gbrain' || (!entry.meta.saved_as && entry.provider.startsWith('login-'));
/** A key and nothing beside it: no sign-in, no login, and nothing that opens 1Password or GBrain's own store. */
export const isKeyAlone = (entry: CredentialEntry): boolean => (entry.kind === 'api_key' || entry.kind === 'bearer') && !!entry.secret.token?.trim() && Object.keys(entry.secret).every(field => field === 'token' || field === 'expiry') && !entry.meta.service_login && !notAKey(entry)
  && !neverGiven(entry.provider) && !isOwnToken(entry.secret.token) && !opensTheVault(entry.secret.token);
/** Whether a saved key may ever go to 1Password. One that expires doesn't: its item couldn't say so. */
const sendable = (entry: CredentialEntry): boolean => isKeyAlone(entry) && entry.secret.expiry === undefined && PROVIDER_SLUG_RE.test(entry.provider) && VALID_ACCOUNT.test(splitCredentialId(entry.id).account);
const titleOf = (id: string, entry: CredentialEntry | undefined): string => {
  const { provider, account } = splitCredentialId(id);
  return entry?.meta.label ?? (account === 'default' ? nameOf(provider) : `${nameOf(provider)} (${account})`);
};

interface Out { id: string; do: 'create' | 'update' | 'compare' | 'archive' | 'gone' | 'never' | 'end'; item: OnePasswordItem | null }
/** What the picked keys need in 1Password, and which keys from a vault before this one have an item here, after `planOf` has settled everything that changed only there. */
function outgoing(entries: Readonly<Record<string, CredentialEntry>>, { vault_id, items: seen, sends = {} }: OnePasswordConnection, items: readonly OnePasswordItem[], choice?: Choice, unsure: ReadonlySet<string> = new Set()): Out[] {
  const moved = Object.values(entries).filter(entry => isMoved(entry, vault_id) && !Object.hasOwn(sends, entry.id)).flatMap(({ id }): Out[] => {
    const same = items.filter(i => asksFor(i, id) && Object.hasOwn(VALUE_FIELD, i.category));
    return same.length === 1 && holdsKey(same[0]!) ? [{ id, do: 'compare', item: same[0]! }] : [];
  });
  return [...moved, ...Object.entries(sends).flatMap(([id, { item_id, sending }]): Out[] => {
    const entry = Object.hasOwn(entries, id) ? entries[id]! : undefined;
    if (isCopyOf(entry, vault_id)) return [];
    const item = items.find(i => i.id === item_id) ?? null, claim = item && claimOf(item.tags), last = item && Object.hasOwn(seen, item.id) ? seen[item.id]! : undefined;
    const asBefore = !!item && last?.id === id && !last.skip && last.changed === item.updated_at, stands = !!item && asksFor(item, id) && holdsKey(item);
    const others = items.filter(i => i.id !== item_id && asksFor(i, id) && Object.hasOwn(VALUE_FIELD, i.category));
    if (item_id !== null && unsure.has(item_id) && others.length === 0) return [];
    if (!entry) {
      if (stands) return others.length === 0 && (asBefore || choiceFor(choice, entries, id) === 'gbrain') ? [{ id, do: 'archive', item }] : []; // of two items GBrain doesn't choose one
      return sending && others.length > 0 ? [] : [{ id, do: 'end', item }]; // one of them can be what GBrain wrote: `applyPlan` finds out once it is read
    }
    if (!sendable(entry)) return [{ id, do: 'never', item }];
    if (stands) return [{ id, do: asBefore ? 'update' : 'compare', item }];
    if (claim && ('skip' in claim || claim.id === id)) return []; // its own row says what is wrong with the item
    if (others.length > 0) return others.length === 1 && holdsKey(others[0]!) ? [{ id, do: 'compare', item: others[0]! }] : [];
    return [{ id, do: item_id === null ? 'create' : 'gone', item }];
  })];
}

export interface KeepChoice { id: string; from: 'gbrain' | '1password' }

/** Brings the picked keys to 1Password, one by one. Each is saved as done before the next, and one that can't go doesn't stop the import, which is done already. */
async function sendPicked(deps: OnePasswordDeps, client: OnePasswordClient, { token, server, entry: { secret: { token: saved } }, vault: { vault_id, token_file, server: via } }: Connected, items: readonly OnePasswordItem[], started: number, choice: Choice | undefined, { room, unsure, again = false, looked = {}, stop: stopped }: { room: Room; unsure?: ReadonlySet<string>; /** The last sync was a moment ago, so a Connect server may not list yet what that one made. */ again?: boolean; /** From the last sync, for the timer's one: what needn't be asked again. */ looked?: Record<string, Looked>; stop: 'read_only' | 'not_sent' | null }): Promise<{ rows: OnePasswordRow[]; can_write: boolean | null; looked: Record<string, Looked> }> {
  const { vault } = deps, clock = deps.now ?? Date.now, check = deps.check ?? checkKey, rows: OnePasswordRow[] = [];
  const entries = await vault.all(), connection = requireConnection(entries).vault, plan = outgoing(entries, connection, items, choice, unsure), secrets = [...savedSecrets(entries), token];
  /** What the last sync found out about these two keys, as long as both are the same. */
  const known = ({ id, do: what, item }: Out): Looked | null => {
    const last = Object.hasOwn(looked, id) ? looked[id]! : null;
    return last && item && (what === 'compare' || what === 'update') && choice?.id !== id && last.item_id === item.id && last.changed === item.updated_at && last.generation === grantGeneration(entries[id] ?? null) ? last : null;
  };
  const found: Record<string, Looked> = {};
  plan.sort((a, b) => Number(b.id === choice?.id) - Number(a.id === choice?.id)); // what the owner just decided goes before what waits
  const compare = plan.filter(out => out.do === 'compare' && !known(out)).map(out => out.item!.id);
  let canWrite: boolean | null = null, stop: 'read_only' | 'not_sent' | 'paused' | null = stopped, failed = 0;
  // What came in is saved by now, so this is no failure of the whole sync: these keys wait, as after a failed write.
  const opened = stopped === 'not_sent' ? { got: new Map() as Opened, left: new Set(compare), failed: null } : await openItems(client, vault_id, compare, room).catch((error): Awaited<ReturnType<typeof openItems>> => {
    if (!passes(error)) throw error;
    return { got: new Map(), left: new Set(), failed: error };
  });
  if (opened.failed) stop = 'not_sent';

  const stillThere = (current: Readonly<Record<string, CredentialEntry>>): Connected => {
    const still = requireConnection(current);
    if (still.entry.secret.token !== saved || still.vault.token_file !== token_file || still.vault.server !== via || still.vault.vault_id !== vault_id) throw new CredentialError('vault_generation_changed', ' for 1Password, which was connected again meanwhile');
    return still;
  };
  /** Saves what is known now about one key and its item, or nothing when `change` gives null. A pick that the owner took back meanwhile stays taken back. */
  const save = (id: string, item: Written | null, change: (entry: CredentialEntry | undefined, picked: boolean) => { set?: CredentialEntry[]; remove?: string[] } | null, from?: KeepChoice['from']): Promise<boolean> => vault.changeEntries(current => {
    const still = stillThere(current);
    const { [id]: picked, ...sends } = still.vault.sends ?? {}, seen = { ...still.vault.items };
    for (const [key, value] of Object.entries(seen)) if (value.id === id) delete seen[key];
    if (item) { if (picked) sends[id] = pickOf(from === 'gbrain' ? { item_id: null, own: true } : from ? { item_id: null } : picked, item.id); seen[item.id] = { changed: item.updated_at, read_at: iso(clock()), id }; }
    const changed = change(current[id], picked !== undefined);
    if (!changed) return { result: false };
    const { set = [], remove = [] } = changed;
    return { set: [...set, { ...still.entry, meta: { ...still.entry.meta, onepassword_vault: { ...still.vault, items: seen, sends } } }], remove, result: true };
  });
  /** Written down before the key goes, or 1Password's answer could get lost, and a key removed here meanwhile would come back from its own item. False: the owner stopped it this moment. */
  const sending = (id: string, hash: string | undefined): Promise<boolean> => vault.changeEntries(current => {
    const still = stillThere(current), { sending: _before, ...picked } = still.vault.sends?.[id] ?? { item_id: null };
    if (!Object.hasOwn(still.vault.sends ?? {}, id)) return { result: false };
    return { set: [{ ...still.entry, meta: { ...still.entry.meta, onepassword_vault: { ...still.vault, sends: { ...still.vault.sends, [id]: { ...picked, ...(hash === undefined ? {} : { sending: hash }) } } } } }], result: true };
  });
  /** Both sides have `key` now. If it was changed here meanwhile, it keeps no mark, and the next sync sends it again. Nor does the owner's own key get one when he stopped it meanwhile. */
  const linked = (id: string, item: Written, key: string, from?: 'gbrain') => save(id, item, (entry, picked) => entry?.secret.token === key && (picked || !(from || connection.sends?.[id]?.own)) ? { set: [{ ...entry, meta: { ...entry.meta, onepassword: { vault_id, item_id: item.id } } }] } : {}, from);

  for (const out of plan) {
    const { id, do: what, item } = out, saved = await vault.all(), entry = saved[id], chosen = choiceFor(choice, saved, id);
    let before = connection.sends?.[id]?.sending; // of a write that was never answered, and that can still arrive
    const say = (state: State, reason: Reason | null, as: { id: string | null; title: string } | null) => rows.push(rowOf(as ?? { id: null, title: titleOf(id, entry) }, id, state, reason, secrets));
    // A choice is for the two keys the owner saw. It isn't saved: later it could overwrite a newer one. Only an item that is as it was goes to the archive at the next sync all the same.
    const row = (state: State, reason: Reason | null = null, as: { id: string | null; title: string } | null = item) => chosen && !(what === 'archive' && connection.items[item!.id]?.changed === item!.updated_at) && state === 'waiting' && reason !== 'to_compare' ? say('conflict', 'keep_again', as) : say(state, reason, as);
    /** As `row`, and the next hourly sync doesn't ask again. An edit in the same minute can have the same time. */
    const settle = (state: Looked['state'], reason: Reason): void => {
      if (clock() - Date.parse(item!.updated_at) >= SETTLED_MS) found[id] = { item_id: item!.id, changed: item!.updated_at, generation: grantGeneration(entry ?? null), state, reason };
      row(state, reason);
    };
    const picked = Object.hasOwn(connectionIn(saved)?.vault.sends ?? {}, id);
    if (!picked && !isMoved(entry, vault_id)) continue; // the owner stopped it this moment
    const last = known(out);
    if (last) { found[id] = last; row(last.state, last.reason as Reason); continue; }
    if (what === 'end') { await save(id, null, () => ({})); continue; }
    if (!!entry !== (what !== 'archive') || isCopyOf(entry, vault_id)) continue; // changed this moment: the next sync looks again
    if (what === 'never' || (entry && !sendable(entry))) { row('skipped', 'never_sent'); continue; }
    try {
      const key = entry?.secret.token ?? '';
      let write: () => Promise<boolean> = async () => false;
      const create = async () => { const made = await client.create(vault_id, { title: clean(titleOf(id, entry), secrets), tags: [tagOf(id)], key }); await linked(id, made, key, 'gbrain'); row('sent', null, { id: made.id, title: titleOf(id, entry) }); return true; };
      const update = async (version = item!) => { const put = await client.change(vault_id, version, VALUE_FIELD[item!.category]!, key); if (put) { await linked(id, put, key, 'gbrain'); row('sent'); } return !!put; };
      if (what === 'create' && before && again && server !== null) { row('waiting', 'not_sent'); continue; }
      if (what === 'archive' && !client.archive) { // Connect could only delete it for good
        await vault.changeEntries(current => {
          const still = stillThere(current), { [id]: sent, ...sends } = still.vault.sends ?? {};
          if (!sent || current[id]) return { result: false };
          return { set: [{ ...still.entry, meta: { ...still.entry.meta, onepassword_vault: { ...still.vault, sends, ...(sent.sending ? { unconfirmed: { ...still.vault.unconfirmed, [id]: sent.sending } } : {}) } } }], result: true };
        });
        row('conflict', 'stays_there');
        continue;
      }
      if (what === 'create') write = create;
      else if (what === 'update') write = () => update();
      else if (what === 'archive') write = async () => { const done = await client.archive!(vault_id, item!); if (done) { await save(id, null, () => ({})); row('archived'); } return done; };
      else if (what === 'gone') {
        if (chosen !== '1password' && before) { await sending(id, undefined); before = undefined; }
        if (chosen === null) { row('conflict', 'gone_there'); continue; }
        if (chosen === '1password') {
          await save(id, null, now => now ? { set: [keep({ ...now, meta: { ...now.meta, onepassword: { vault_id, item_id: connection.sends![id]!.item_id! } } }, 'item_gone', clock())], remove: [id] } : {});
          row('removed', 'item_gone');
          continue;
        }
        write = create;
      } else {
        const answer = opened.got.get(item!.id), read = answer && valueOf(item!, answer.fields, token);
        if (!read) { row('waiting', opened.left.has(item!.id) ? 'paused' : 'not_given'); continue; }
        if (before && ('skip' in read || !wroteIt(connection, id, read.value))) { await sending(id, undefined); before = undefined; } // the owner's, whatever he puts there later
        if ('skip' in read) { settle('skipped', read.skip); continue; }
        secrets.push(read.value); // a title can have it in it
        if (read.value === key) { await linked(id, { id: item!.id, updated_at: answer!.updated_at }, key, wroteIt(connection, id, key) ? 'gbrain' : undefined); row('unchanged'); continue; }
        const own = picked && wroteIt(connection, id, read.value); // GBrain wrote that one and never heard back: nobody else changed it
        if (chosen === null && !own) { settle('conflict', 'differ'); continue; }
        if (chosen === 'gbrain' && !picked) { // it was never to go there, so it only stays here, as the owner's own
          await save(id, null, now => now?.secret.token === key ? { set: [unmarked(now)] } : null);
          row('conflict', 'set_by_hand');
          continue;
        }
        if (chosen === '1password') {
          const tried = await check(splitCredentialId(id).provider, read.value);
          if (tried === 'refused' || tried === 'unreachable') { row(skippedOr(tried === 'refused' ? 'refused' : 'provider_unreachable'), tried === 'refused' ? 'refused' : 'provider_unreachable'); continue; }
          const mark = { vault_id, item_id: item!.id };
          const taken = await save(id, { id: item!.id, updated_at: answer!.updated_at }, now => now?.secret.token !== key ? null : { set: [
            keep({ ...now, meta: { ...now.meta, onepassword: mark } }, 'replaced', clock()), copyOf(item!, id, { ...read, check: tried }, { before: now, stopped: false, vaultId: vault_id, secrets, at: iso(clock()) }),
          ] }, '1password');
          if (!taken) { row('waiting', 'to_compare'); continue; } // set here again meanwhile
          row('changed', tried === 'not_tried' || tried === 'unclear' ? tried : null);
          continue;
        }
        write = () => update({ ...item!, updated_at: answer!.updated_at });
      }
      if (!stop && clock() - started > WRITE_WITHIN_MS) stop = 'not_sent';
      if (!stop && !room.write()) stop = 'paused';
      if (stop) { row(skippedOr(stop), stop); continue; }
      if (entry && !await sending(id, [...new Set([...before?.split(' ') ?? [], hashOf(key)])].join(' '))) continue;
      if (await write()) canWrite = true;
      else { if (entry) await sending(id, before); row('waiting', 'not_sent'); } // the item has another version, so nothing was written. That version can be GBrain's own earlier write
    } catch (error) {
      if (error instanceof WriteRefused) {
        if (error.reason === 'read_only') { canWrite = false; stop = 'read_only'; }
        if (entry) await sending(id, before); // 1Password said no, so nothing of this one is there
        if (error.reason === 'cannot_edit') settle('skipped', error.reason);
        else row(error.reason === 'changed_meanwhile' ? 'waiting' : 'skipped', error.reason === 'changed_meanwhile' ? 'not_sent' : error.reason);
      } else if (passes(error)) {
        if (error.code === 'onepassword_rate_limited' || ++failed > 1) stop = 'not_sent';
        row('waiting', 'not_sent');
      } else throw error;
    }
  }
  return { rows, can_write: canWrite, looked: found };
}

export interface SendableKey {
  id: string; title: string;
  /** The owner picked it: a change or removal here goes to 1Password. */
  picked: boolean;
  /** An item that can hold a key has its tag already. Picking it makes no second one. */
  in_1password: boolean;
}
/** The saved keys that could go to 1Password. Names only, and nothing is changed. */
export async function sendList(deps: OnePasswordDeps): Promise<{ vault: VaultName; keys: SendableKey[]; can_write: boolean | null }> {
  const entries = await deps.vault.all(), connected = requireConnection(entries, envOf(deps)), { vault } = connected, secrets = [...savedSecrets(entries), connected.token];
  const { items, name } = await look(await open(deps, connected), vault, hasItems(entries, vault), false);
  return {
    vault: { id: vault.vault_id, name: clean(name, secrets) }, can_write: readSyncState(deps.vault.path).can_write ?? null,
    keys: Object.values(entries).filter(sendable).map(entry => ({ id: entry.id, title: clean(titleOf(entry.id, entry), secrets), picked: Object.hasOwn(vault.sends ?? {}, entry.id), in_1password: items.some(item => asksFor(item, entry.id) && Object.hasOwn(VALUE_FIELD, item.category)) })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** These keys are about to be replaced from a file that can be older than 1Password, so the next sync compares them instead of sending them. */
export async function compareNext(vault: FileVaultBackend, ids: readonly string[]): Promise<void> {
  await vault.changeEntries(entries => {
    const found = connectionIn(entries), seen = Object.entries(found?.vault.items ?? {}), rest = seen.filter(([, { id }]) => !id || !ids.includes(id));
    return { set: found && rest.length < seen.length ? [{ ...found.entry, meta: { ...found.entry.meta, onepassword_vault: { ...found.vault, items: Object.fromEntries(rest) } } }] : [], result: undefined };
  });
}

/** The owner's choice, as long as the key here is still the one it was about. */
interface Choice extends KeepChoice { had: string | null | undefined }
const keyAt = (entries: Readonly<Record<string, CredentialEntry>>, id: string): string | null | undefined => Object.hasOwn(entries, id) ? entries[id]!.secret.token : null;
const choiceFor = (choice: Choice | undefined, entries: Readonly<Record<string, CredentialEntry>>, id = choice?.id): KeepChoice['from'] | null => choice && choice.id === id && keyAt(entries, id) === choice.had ? choice.from : null;
/** What changes here before a choice is carried out, so that both sides are compared, also when only one of them changed: an ordinary sync would follow that change, whichever side the owner named. */
function toCompare(entries: Readonly<Record<string, CredentialEntry>>, choice: Choice | undefined): CredentialEntry[] {
  const from = choiceFor(choice, entries);
  if (!choice || !from) return [];
  const { entry, vault } = requireConnection(entries), { id } = choice, held = Object.hasOwn(entries, id) ? entries[id]! : undefined, picked = vault.sends?.[id];
  if (from === 'gbrain' && !held) return []; // removed here, and that counts: `planOf` and `outgoing` see to it
  const items = Object.fromEntries(Object.entries(vault.items).filter(([, last]) => last.id !== id));
  const sends = from === '1password' && picked ? { ...vault.sends, [id]: pickOf(picked, picked.item_id, picked.gone) } : vault.sends;
  return [...(from === 'gbrain' && isCopyOf(held, vault.vault_id) ? [unmarked(held!)] : []), { ...entry, meta: { ...entry.meta, onepassword_vault: { ...vault, items, ...(sends ? { sends } : {}) } } }];
}
const withThese = (entries: Readonly<Record<string, CredentialEntry>>, changed: readonly CredentialEntry[]): Record<string, CredentialEntry> => ({ ...entries, ...Object.fromEntries(changed.map(entry => [entry.id, entry])) });

const unmarked = (entry: CredentialEntry): CredentialEntry => { const { onepassword: _item, ...meta } = entry.meta; return { ...entry, meta }; };
/** The owner's own keys among the picked ones, without the mark of their item, also of one in a vault before this one: the sync leaves them alone from then on. */
const givenBack = (entries: Readonly<Record<string, CredentialEntry>>, { sends = {} }: OnePasswordConnection, ids: readonly string[]): CredentialEntry[] => ids.flatMap(id => {
  const key = Object.hasOwn(entries, id) ? entries[id]! : undefined;
  return sends[id]?.own && key?.meta.onepassword ? [unmarked(key)] : [];
});

/** The owner's yes, for these names only, or the end of it. It sends nothing yet, and taking it back changes no value on either side. */
export async function pick(deps: OnePasswordDeps, ids: readonly string[], yes: boolean): Promise<string[]> {
  const asked = [...new Set(ids.map(id => id.trim().toLowerCase()))];
  return await deps.vault.changeEntries(entries => {
    const { entry, vault } = requireConnection(entries), sends = { ...vault.sends }, unconfirmed = { ...vault.unconfirmed };
    if (yes && !vault.started_at) throw new CredentialError('creds_input_invalid', ' (do the first sync before you pick keys to send: gbrain creds 1password sync)');
    for (const id of asked) {
      const key = Object.hasOwn(entries, id) ? entries[id]! : undefined;
      if (yes ? !key || !sendable(key) : !Object.hasOwn(sends, id)) throw new CredentialError('creds_input_invalid', ' (one of these names isn\'t in the list of keys that can be picked; gbrain creds 1password send shows it)');
      if (!yes) {
        if (sends[id]!.sending) unconfirmed[id] = sends[id]!.sending!;
        delete sends[id];
      }
      else sends[id] ??= { ...(isCopyOf(key, vault.vault_id) ? { item_id: key!.meta.onepassword!.item_id } : { item_id: null, own: true as const }), ...(unconfirmed[id] ? { sending: unconfirmed[id] } : {}) };
      if (yes) delete unconfirmed[id];
    }
    return { set: [...(yes ? [] : givenBack(entries, vault, asked)), { ...entry, meta: { ...entry.meta, onepassword_vault: { ...vault, sends, ...(vault.unconfirmed || Object.keys(unconfirmed).length > 0 ? { unconfirmed } : {}) } } }], result: asked };
  });
}

const waitAfter = (failures: number): number => Math.min(SYNC_EVERY_MS * 2 ** Math.max(failures - 1, 0), LONGEST_WAIT_MS);

export interface SyncOptions {
  /** For one key that is different on the two sides: the side that counts. */
  keep?: KeepChoice;
  /** The owner says that the vault really is empty. */
  vaultIsEmpty?: boolean;
  /** From the timer: does nothing unless a sync is due. */
  scheduled?: boolean;
}

/** One sync. Null only for a scheduled one that isn't due. A failure is written down and thrown, and has changed no key. */
export async function sync(deps: OnePasswordDeps, options: SyncOptions = {}): Promise<OnePasswordRow[] | null> {
  const { vault } = deps, clock = deps.now ?? Date.now, check = deps.check ?? checkKey;
  const release = await vault.leaseRefresh(CONNECTION_ID, 0).catch(error => { throw isCredentialError(error) && error.code === 'refresh_lease_busy' ? new CredentialError('onepassword_busy') : error; });
  const started = clock();
  let goesOn = false, fromFile = false;
  try {
    const state = readSyncState(vault.path);
    if (options.scheduled && !(state.next_at && Date.parse(state.next_at) <= clock())) return null;
    trimAsked(vault.path, started);
    if (options.scheduled && usedToday(deps) >= HOURLY_UNTIL && (connectionIn(await vault.all(), envOf(deps))?.server ?? null) === null) { writeState(vault.path, { ...state, next_at: iso(started + SYNC_EVERY_MS) }); return null; } // the status says so
    goesOn = state.next_at !== null;
    try {
      const entries = await vault.all(), found = requireConnection(entries, envOf(deps)), { vault_id } = found.vault, { server } = found;
      fromFile = found.vault.token_file !== undefined && !found.from_env;
      const connected: Connected = { entry: found.entry, vault: found.vault, server, from_env: found.from_env, token: found.token }; // one read of the token for the whole sync
      const { token } = connected, token_hash = hashOf(token).slice(0, 16), canWrite = (state.server ?? null) === server && state.token_hash === token_hash ? state.can_write : null; // what one token may do says nothing about another
      goesOn ||= !!connected.vault.started_at;
      if (options.keep && !Object.hasOwn(connected.vault.sends ?? {}, options.keep.id) && !isMoved(Object.hasOwn(entries, options.keep.id) ? entries[options.keep.id] : undefined, vault_id)) throw new CredentialError('creds_input_invalid', ' (this key isn\'t one of those that go to 1Password)');
      const client = await open(deps, connected);
      const { items: listed, name } = await look(client, connected.vault, hasItems(entries, connected.vault), options.vaultIsEmpty === true);
      const { items, unsure, missing } = server === null || (options.vaultIsEmpty && listed.length === 0) ? { items: listed, unsure: undefined, missing: undefined } : trusted(connected.vault, entries, listed, state.missing, started);
      const choice: Choice | undefined = options.keep && { ...options.keep, had: keyAt(entries, options.keep.id) };
      const asked = withThese(entries, toCompare(entries, choice)), askedVault = requireConnection(asked).vault;
      // Somebody who runs it by hand can have mended what was wrong with a key, so then each one is tried again.
      const due = options.scheduled ? started : undefined, room = roomFor(deps, started, server);
      const inUse = new Set(copiesOf(asked, vault_id).map(entry => entry.meta.onepassword!.item_id));
      /** A key in use goes first, also one that gets another name, then one that is new, then the ones to try again. */
      const order = ({ item, id }: Step): number => Object.hasOwn(asked, id!) || inUse.has(item.id) ? 0 : Object.hasOwn(askedVault.items, item.id) ? 2 : 1;
      const wanted = planOf(asked, askedVault, items, choice, due, unsure).steps.filter(step => step.do === 'read').sort((a, b) => order(a) - order(b));
      const { got, left, failed } = await openItems(client, vault_id, wanted.map(step => step.item.id), room, choice ? 1 : 0);
      const reads = new Map<string, Read>();
      await Promise.all(wanted.map(async ({ item, id }) => {
        const answer = got.get(item.id);
        if (!answer) return;
        const value = valueOf(item, answer.fields, token);
        // With an older version than before, only the same key counts: that one can't be a step back.
        if (server !== null && (answer.updated_at < item.updated_at || isBehind(askedVault, item)) && !('value' in value && asked[id!]?.secret.token === value.value)) { reads.set(item.id, { skip: 'not_listed', again: true }); return; }
        if ('skip' in value) { reads.set(item.id, value); return; }
        const mine = isCopyOf(asked[id!], vault_id) && asked[id!]!.meta.onepassword!.item_id === item.id ? asked[id!]! : null;
        const tried = mine?.secret.token === value.value || (!asked[id!] && wroteIt(askedVault, id!, value.value)) ? 'same' : await check(splitCredentialId(id!).provider, value.value);
        // Both are asked again next time: a provider can be wrong about a key for a while, and a new one can take a minute to work.
        reads.set(item.id, tried === 'refused' ? { skip: 'refused', again: true } : tried === 'unreachable' ? { skip: 'provider_unreachable', again: true } : { ...value, check: tried });
      }));
      const now = clock();
      const cameIn = await vault.changeEntries(current => {
        const still = requireConnection(current);
        if (grantGeneration(still.entry) !== grantGeneration(connected.entry)) throw new CredentialError('vault_generation_changed', ' for 1Password, which was connected again meanwhile');
        const changed = toCompare(current, choice), view = withThese(current, changed), plan = applyPlan(view, { ...connected, entry: view[CONNECTION_ID]!, vault: requireConnection(view).vault }, items, reads, name, now, choice, due, left, unsure);
        const done = new Set([...plan.set.map(entry => entry.id), ...plan.remove]);
        return { ...plan, set: [...changed.filter(entry => !done.has(entry.id)), ...plan.set] };
      });
      const sent = await sendPicked(deps, client, connected, items, started, choice, { room, unsure, again: !!state.last_attempt_at && started - Date.parse(state.last_attempt_at) < MISSING_FOR_MS, ...(options.scheduled ? { looked: state.looked } : {}), stop: failed ? 'not_sent' : options.scheduled && canWrite === false ? 'read_only' : null });
      const rows = sorted([...cameIn, ...sent.rows]), failures = failed ? state.failures + 1 : 0;
      writeState(vault.path, { version: 1, last_attempt_at: iso(now), last_success_at: failed ? state.last_success_at : iso(now), next_at: iso(now + (failed ? waitAfter(failures) : SYNC_EVERY_MS)), failures, error: failed && errorOf(failed, now), rows, can_write: sent.can_write ?? canWrite, token_hash, server, looked: sent.looked, ...(missing ? { missing } : {}) });
      return rows;
    } catch (caught) {
      const error = isCredentialError(caught) ? caught : new CredentialError('creds_internal');
      if (error.code === 'onepassword_not_connected') rmSync(statePath(vault.path), { force: true }); // or the schedule would try each minute
      else if (error.code !== 'vault_generation_changed') { // whoever changed the connection meanwhile has written how it stands
        // The right token can be back in its file any time, and nobody tells the sync: no longer waits for that.
        const now = clock(), failures = fromFile && ['onepassword_token_file', 'onepassword_token_invalid', 'onepassword_vault_missing'].includes(error.code) ? 0 : state.failures + 1;
        writeState(vault.path, { ...state, last_attempt_at: iso(now), failures, error: errorOf(error, now), next_at: goesOn ? iso(now + waitAfter(failures)) : null });
      }
      throw caught;
    }
  } finally { release(); }
}

/** Makes a sync due when the note of the last one is missing, such as after only credentials.json was restored. */
export async function resume(vault: FileVaultBackend, now = Date.now()): Promise<void> {
  if (!existsSync(statePath(vault.path)) && connectionIn(await vault.all())?.vault.started_at) writeState(vault.path, { ...BLANK, next_at: iso(now) });
}

/** Forgets the token and stops the sync. Every key stays, here and in 1Password. */
export async function disconnect(deps: OnePasswordDeps): Promise<{ kept: string[] }> {
  const kept = await deps.vault.changeEntries(entries => {
    const { vault } = requireConnection(entries);
    return { set: givenBack(entries, vault, Object.keys(vault.sends ?? {})), remove: [CONNECTION_ID], result: Object.values(entries).filter(entry => isCopyOf(entry, vault.vault_id) || isMoved(entry, vault.vault_id)).map(entry => entry.id).sort() };
  });
  rmSync(statePath(deps.vault.path), { force: true });
  return { kept };
}

/** Puts a copy that was taken out of use back, as a key of the owner's own: the sync leaves it alone from then on. */
export async function restore(deps: OnePasswordDeps, id: string): Promise<{ id: string }> {
  const now = (deps.now ?? Date.now)(), asked = id.trim().toLowerCase();
  return await deps.vault.changeEntries(entries => {
    const copy = Object.values(entries).filter(entry => entry.meta.onepassword_removed?.id === asked || (entry.meta.onepassword_removed && entry.id === asked))
      .sort((a, b) => b.meta.onepassword_removed!.removed_at.localeCompare(a.meta.onepassword_removed!.removed_at))[0];
    if (!copy) throw new CredentialError('onepassword_cannot_restore', ` (nothing with the name ${clean(asked, savedSecrets(entries))} is kept)`);
    const { onepassword: _item, onepassword_removed: gone, ...meta } = copy.meta;
    if (entries[gone!.id]) throw new CredentialError('onepassword_cannot_restore', ` (${gone!.id} has another key now)`);
    const entry: CredentialEntry = { ...copy, id: gone!.id, provider: splitCredentialId(gone!.id).provider, meta: { ...meta, ...(isProviderKeyId(gone!.id) && !meta.use_declined_at ? { use_allowed_at: iso(now) } : {}) } };
    const connection = connectionIn(entries), { [entry.id]: picked, ...sends } = connection?.vault.sends ?? {};
    const ended = connection && picked ? [{ ...connection.entry, meta: { ...connection.entry.meta, onepassword_vault: { ...connection.vault, sends } } }] : []; // or the next sync would write it over the one in 1Password
    return { set: [entry, ...ended], remove: [copy.id], result: { id: entry.id } };
  });
}

/** A key that its owner withdrew in 1Password and that nothing replaced here. */
export interface Withdrawn {
  id: string; title: string | null; since: string; because: string; restorable_until: string; restore: string;
  /** The key GBrain calls the service with now, such as OPENAI_API_KEY. Null: none, or GBrain itself doesn't call it. */
  in_use_instead: string | null;
  /** What GBrain can't do without the key. */
  stands_still: string[];
  message: string;
}

export interface OnePasswordStatus {
  connected: boolean;
  vault: VaultName | null;
  encryption: { on: boolean; message: string };
  /** Where the token is. `problem`: why it can't be read from its file right now. */
  token: { from: 'saved' | 'file' | 'env'; file: string | null; problem: string | null } | null;
  schedule: { on: boolean; every_minutes: number; next_at: string | null };
  last_attempt_at: string | null; last_success_at: string | null;
  last_error: SyncError | null;
  /** No sync has gone through for three hours although it is switched on. */
  stale: string | null;
  /** The way GBrain asks 1Password. `server`: the owner's Connect server. `from_env`: it comes from OP_CONNECT_HOST and OP_CONNECT_TOKEN, which go first. */
  via: { kind: 'service_account' | 'connect'; server: string | null; from_env: boolean } | null;
  /** What GBrain itself asked 1Password. `left_in_account`: null, because 1Password doesn't tell programs how much of the limit of the whole account is left. */
  requests: { last_24_hours: number; items_opened: number; left_in_account: null; /** The hourly sync waits until GBrain has asked less. */ paused: boolean; /** Items and keys that wait for a later sync. */ waiting: number; message: string };
  items: OnePasswordRow[]; counts: Record<State, number>;
  withdrawn: Withdrawn[];
  /** The direction to 1Password. `can_write`: null until it was tried once with this token. */
  send: { keys: string[]; can_write: boolean | null; message: string | null };
  removed_copies: Array<{ id: string; removed_at: string; restorable_until: string }>;
}

/** `tokenFile`: where the token is about to come from, or null when it is about to be saved. Without it: as it is now. */
export async function encryptionOf(vault: FileVaultBackend, tokenFile?: string | null): Promise<OnePasswordStatus['encryption']> {
  const on = await vault.encrypted(), file = tokenFile === undefined ? connectionIn(await vault.all())?.vault.token_file ?? null : tokenFile;
  const what = file === null ? 'the token and every key that comes in are' : 'every key that comes in is';
  return { on, message: (on
    ? `${file === null ? 'The token and the keys' : 'The keys'} are saved encrypted on this computer.`
    : `Encryption is off: ${what} saved as readable text in a file on this computer, which only this computer's user account may open. To encrypt ${file === null ? 'them' : 'the keys'}, set up gbrain custody first.`)
    + (file === null ? '' : ' The token stays in its own file, and GBrain saves no copy of it.') };
}
function tokenStatus(found: Connected | null): OnePasswordStatus['token'] {
  if (found?.from_env) return { from: 'env', file: null, problem: null };
  const file = found?.vault.token_file, read = file === undefined ? null : tokenIn(file, found!.server !== null);
  return found && { from: file === undefined ? 'saved' : 'file', file: file ?? null, problem: read && 'problem' in read ? new CredentialError('onepassword_token_file', ` (${file}: ${read.problem})`).problem : null };
}

async function withdrawnFrom(entries: Readonly<Record<string, CredentialEntry>>, deps: OnePasswordDeps): Promise<Withdrawn[]> {
  const latest = new Map<string, CredentialEntry>();
  for (const entry of Object.values(entries)) {
    const gone = entry.meta.onepassword_removed;
    if (gone && gone.because !== 'replaced' && !entries[gone.id] && !(latest.get(gone.id)?.meta.onepassword_removed!.removed_at! > gone.removed_at)) latest.set(gone.id, entry);
  }
  return await Promise.all([...latest].sort(([a], [b]) => a.localeCompare(b)).map(async ([id, entry]): Promise<Withdrawn> => {
    const { removed_at, because } = entry.meta.onepassword_removed!, { provider } = splitCredentialId(id), service = nameOf(provider);
    const [{ providerKeyReport, PAID_JOB_LABELS }, { configureGatewayIfUninitialized }] = await Promise.all([import('../ai/saved-key-report.ts'), import('../ai/gateway.ts')]);
    configureGatewayIfUninitialized(); // a command of its own has no models set up yet, and then nothing would seem to use the key
    const report = isProviderKeyId(id) ? await providerKeyReport(provider, deps.env ?? process.env) : null;
    const instead = report?.key_in_use === 'environment' ? report.env_var_name : report?.key_in_use === 'config_file' ? 'the key in config.json' : null;
    const jobs = report && !instead ? report.background_jobs.length > 0 ? report.background_jobs.map(job => job.label)
      : provider === 'exa' ? ['Search the web for duplicate people'] : provider === 'github' ? ['Read GitHub sources that were allowed to use this key']
        : provider === 'voyage' ? Object.values(PAID_JOB_LABELS.search_index) : [`Everything that is set up to use ${service}`] : [];
    const restore = `gbrain creds 1password restore ${id}`;
    const what = `${id} isn't used since ${removed_at}, because ${{ item_gone: 'its item is gone from 1Password', tag_gone: 'its tag was removed in 1Password', tag_changed: 'its tag in 1Password names another key now', replaced: 'another key took its place' }[because]}.`;
    return {
      id, title: entry.meta.label ?? null, since: removed_at, because, restorable_until: iso(Date.parse(removed_at) + KEEP_REMOVED_MS), restore, in_use_instead: instead, stands_still: jobs,
      message: `${what} ${instead ? `GBrain calls ${service} with ${instead} instead.` : report ? `No other ${service} key is set, so this stands still: ${jobs.join('; ')}.` : 'GBrain itself doesn\'t use it, but programs that read it here no longer find it.'} To bring it back, tag it in 1Password again or run ${restore}. To leave it out and end this message: gbrain creds remove ${entry.id}`,
    };
  }));
}

function requestsOf(deps: OnePasswordDeps, server: string | null, on: boolean, rows: readonly OnePasswordRow[], now: number): OnePasswordStatus['requests'] {
  const { requests, items } = askedToday(deps.vault.path, now), paused = on && server === null && requests + items >= HOURLY_UNTIL, waiting = rows.filter(row => row.reason === 'paused').length;
  return { last_24_hours: requests, items_opened: items, left_in_account: null, paused, waiting, message: server === '' ? 'OP_CONNECT_HOST isn\'t an address such as http://localhost:8080, so GBrain can\'t ask your Connect server.' : server !== null ? `GBrain asks your own 1Password Connect server at ${server}, so 1Password\'s daily limit doesn\'t count.` : `GBrain itself sent 1Password ${requests} ${requests === 1 ? 'request' : 'requests'} in the last 24 hours and opened ${items} ${items === 1 ? 'item' : 'items'}. This isn't what is left: the daily limit is for the whole 1Password account, other programs use it too, and 1Password doesn't tell GBrain where it stands.`
    + (paused ? ' That is a lot for one day, so the hourly sync waits until it is less. Every key stays in use.' : '') + (waiting > 0 ? ` ${waiting === 1 ? '1 key waits' : `${waiting} keys wait`} so that the limit isn't used up. The hourly sync goes on with them by itself.` : '') };
}

export async function status(deps: OnePasswordDeps): Promise<OnePasswordStatus> {
  const { vault } = deps, now = (deps.now ?? Date.now)(), entries = await vault.all(), found = connectionIn(entries, envOf(deps)), state = found ? readSyncState(vault.path) : BLANK;
  const since = state.last_success_at ?? found?.vault.started_at ?? null;
  const late = !!found?.vault.started_at && !!since && now - Date.parse(since) > STALE_MS;
  const requests = requestsOf(deps, found?.server ?? null, !!found?.vault.started_at, state.rows, now);
  return {
    connected: found !== null,
    vault: found && { id: found.vault.vault_id, name: found.vault.vault_name },
    encryption: await encryptionOf(vault),
    token: tokenStatus(found),
    schedule: { on: !!found?.vault.started_at, every_minutes: SYNC_EVERY_MS / 60_000, next_at: state.next_at },
    last_attempt_at: state.last_attempt_at, last_success_at: state.last_success_at, last_error: state.error,
    via: found && { kind: found.server === null ? 'service_account' : 'connect', server: found.server, from_env: found.from_env },
    requests,
    stale: !late || requests.paused ? null : state.error ? `No sync has gone through since ${since}. ${state.error.what_helps}`
      : `No sync has run since ${since}. It runs while GBrain runs: start gbrain serve or gbrain autopilot, or run gbrain creds 1password sync yourself.`,
    items: state.rows, counts: countsOf(state.rows),
    withdrawn: await withdrawnFrom(entries, deps),
    send: { keys: Object.keys(found?.vault.sends ?? {}).sort(), can_write: state.can_write ?? null, message: state.can_write === false ? explain('read_only', { id: null, kept: false }) : null },
    removed_copies: Object.values(entries).flatMap(entry => entry.meta.onepassword_removed ? [{ id: entry.meta.onepassword_removed.id, removed_at: entry.meta.onepassword_removed.removed_at, restorable_until: iso(Date.parse(entry.meta.onepassword_removed.removed_at) + KEEP_REMOVED_MS) }] : []).sort((a, b) => a.id.localeCompare(b.id)),
  };
}
