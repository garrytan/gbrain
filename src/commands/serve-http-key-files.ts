/**
 * Private key files on the owner's dashboard, and turning encryption on there.
 *
 * Both use the encrypted store of `gbrain custody`. Setting it up writes the recovery key to no file: the browser gets a
 * new one, nothing is changed, and the store is only made once the owner has pasted it back from where they saved it.
 * The recovery key and the files never go into a log, an error or an address, and no answer with one is cached. These
 * routes need the web admin session, as every route of the Credentials page does.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Express, Request, RequestHandler, Response } from 'express';
import { readableSignInNotices } from '../core/connectors/sign-in-custody.ts';
import { buildProblemDetails, ConnectionProblemError, isConnectionProblemError, type ProblemDetails } from '../core/creds/problem-details.ts';
import { SAVED_KEYS_ID } from '../core/creds/vault-seal.ts';
import { FileVaultBackend, type CredentialVault } from '../core/creds/vault.ts';
import { autoUpload, tendSavedKeys, type Target } from '../core/custody/after-change.ts';
import { countedPlace } from '../core/custody/bundle.ts';
import type { CustodyDirs } from '../core/custody/change.ts';
import { inspectSshKey, MAX_FILE_BYTES } from '../core/custody/content.ts';
import { initWithExistingKey, keyFileStatus, previewRemove, putCredential, readCredential, removeCredential, replaceMachineKey, requireId, requireVersion, summaryOf, type GivenKey, type Notice } from '../core/custody/entries.ts';
import { custodyError, invalid, isCustodyError } from '../core/custody/errors.ts';
import { custodyFailure } from '../core/custody/failure.ts';
import { listCredentials } from '../core/custody/inspect.ts';
import { resolveReal } from '../core/custody/destination.ts';
import { machineKeyFolder, newRecoveryKey, parseRecoveryKey } from '../core/custody/keys.ts';
import { recordUse } from '../core/custody/log.ts';
import { configuredDestination, configuredTarget, destinationRules } from '../core/custody/places.ts';
import { confirmRecovery } from '../core/custody/recovery.ts';
import { custodyDirs, keyFilesPresent, readState, storeStatus } from '../core/custody/state.ts';
import type { BrainEngine } from '../core/engine.ts';
import { codeClass } from '../core/error-catalogue.ts';
import { loadSourcePaths } from '../core/sources-load.ts';
import { gbrainPath } from '../core/config.ts';
import { CONNECTIONS_API_VERSION } from './serve-http-connections-model.ts';
import { logSavedKeyAction, mayShowKeys, type SavedKeyAction } from './serve-http-key-view.ts';

/** A file as base64, its name and the rest of the JSON around it. */
const MAX_UPLOAD_BYTES = Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4096;

type Body = Record<string, unknown>;
export interface KeyFilesDeps {
  requireAdmin: RequestHandler;
  connectionsLimit: RequestHandler;
  guardMutation: RequestHandler;
  vault: CredentialVault;
  engine: BrainEngine;
  issuerUrl: URL;
  env: Record<string, string | undefined>;
  /** Replaces the configured storage in tests. */
  target?: Target;
  csrf: (req: Request) => string;
  sessionOf: (req: Request) => string;
  readBody: (req: Request, correlationId: string, maxBytes: number) => Promise<{ ok: true; body: Body } | { ok: false; problem: ProblemDetails }>;
  sendProblem: (res: Response, problem: ProblemDetails) => void;
  setSecurityHeaders: (res: Response, correlationId: string) => void;
  log: (line: string) => void;
}

const text = (body: Body, field: string): string => {
  const value = body[field];
  if (typeof value !== 'string' || value === '') throw invalid(`The request has no ${field}.`, { detail: { field } });
  return value;
};

/** Said at the start of a server and on the page. The saved keys stay as they are, and everything else works. */
const LOCKED = 'The saved sign-ins are encrypted and can\'t be opened, because the key file of this computer is missing or is another one. Nothing was deleted or changed.';
/** Where the key file should be and how to get the saved keys back, or null when it opens them or nothing is encrypted. */
async function whyLocked(dirs: CustodyDirs): Promise<string | null> {
  if (storeStatus(dirs) === 'absent') return null;
  const state = readState(dirs);
  if (await keyFileStatus(state) === 'ready') return null;
  return `${LOCKED} It should be at ${state.machine_key.path}. If the host puts it there, set it again in the host's settings and restart. If it is gone, the recovery key opens them again.`;
}
/** One line in the log of a server that starts without its machine key. It never stops the start. */
export async function sayWhenLocked(log: (line: string) => void): Promise<void> {
  try { const why = await whyLocked(custodyDirs()); if (why) log(`[saved-keys] WARNING: ${why} On this computer: gbrain custody machine-key new`); } catch { /* silent-read-ok: doctor names a damaged store */ }
}

const realPath = (path: string): string => existsSync(path) ? realpathSync(path) : path;

/** An SSH key that GBrain can check is stored as one. Every other file is kept as it is. */
function typeOf(bytes: Buffer): 'ssh_private_key' | 'secret_file' {
  try { inspectSshKey(bytes); return 'ssh_private_key'; } catch { return 'secret_file'; } // silent-read-ok: not an SSH key
}

export function mountKeyFiles(app: Express, deps: KeyFilesDeps): void {
  const { requireAdmin, connectionsLimit, guardMutation, vault } = deps;
  if (!(vault instanceof FileVaultBackend)) return; // the store of private key files is beside the vault file
  const savedKeys = vault, dirs: CustodyDirs = custodyDirs(dirname(vault.path));
  // The settings are those of this process's own gbrain folder. The storage in them isn't for another folder's keys.
  const own = realPath(dirs.home) === realPath(gbrainPath());
  const target: Target = deps.target ?? (own ? configuredTarget : async () => null);
  const storage = async (): Promise<string | null> => deps.target ? countedPlace(await deps.target()) : own ? (await configuredDestination()).destination : null;
  const rules = async () => destinationRules(dirs, null, { git: false, unchecked: false }, await loadSourcePaths(deps.engine));
  const fileId = (raw: unknown): string => {
    const id = requireId(String(raw ?? ''));
    if (id === SAVED_KEYS_ID) throw custodyError('custody_not_found', 'No stored credential has that name.');
    return id;
  };

  const send = (res: Response, correlationId: string, payload: Body): void => {
    deps.setSecurityHeaders(res, correlationId);
    res.status(200).type('application/json; charset=utf-8').send(JSON.stringify({ api_version: CONNECTIONS_API_VERSION, ...payload }));
  };
  const answer = (run: (req: Request, body: Body, correlationId: string) => Promise<Body>, maxBytes: number | null = 64 * 1024): RequestHandler => async (req, res) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    try {
      const read = maxBytes === null ? { ok: true as const, body: {} } : await deps.readBody(req, correlationId, maxBytes);
      if (!read.ok) return deps.sendProblem(res, read.problem);
      send(res, correlationId, await run(req, read.body, correlationId));
    } catch (error) {
      if (isConnectionProblemError(error)) return deps.sendProblem(res, error.problem);
      const { json } = custodyFailure(error), code = String(json.code);
      deps.log(`[key-files] ${correlationId} ${code}`);
      deps.setSecurityHeaders(res, correlationId);
      const status = code === 'custody_not_found' ? 404 : code === 'custody_input_invalid' ? 400 : code === 'custody_recovery_mismatch' || codeClass(code) === 'caller' ? 409 : 503;
      res.status(status).type('application/json; charset=utf-8').send(JSON.stringify({ ...json, correlation_id: correlationId }));
    }
  };
  const refusePublic = (req: Request, correlationId: string): void => {
    if (!mayShowKeys(req, deps.issuerUrl, deps.env)) throw new ConnectionProblemError(buildProblemDetails({ code: 'KEY_VIEW_PRIVATE_ONLY', detail: 'Keys are shown only over your private network, and this address is public.', correlationId }));
  };
  /** What was done is written down once it is done. A log that can't be written doesn't undo it. */
  const logged = async (req: Request, action: SavedKeyAction, name: string): Promise<void> => {
    try { await logSavedKeyAction(deps.engine, action, name, deps.sessionOf(req)); } catch { deps.log(`[key-files] ${action} of ${name} is done, but its log row could not be written`); }
  };
  /** `machine_key_exists`: the caller says that the host made the file. A missing one would be written here, and be gone with the next deploy. */
  const machineKeyPath = (body: Body): string | null => {
    if (body.machine_key_path === undefined) return null;
    const path = text(body, 'machine_key_path');
    if (body.machine_key_exists === true && !existsSync(resolveReal(path))) throw invalid(`There is no key file at ${path} yet. Nothing was changed.`, { next: 'Add it in the settings of the host and restart GBrain or deploy it again. Then try this again.', detail: { field: 'machine_key_path' } });
    return path;
  };
  const requireReady = (): void => {
    if (storeStatus(dirs) === 'absent' || !readState(dirs).recovery.confirmed_at) throw custodyError('custody_not_initialized', 'Set up encryption first. Private key files are only kept encrypted.', { next: 'Choose Set up encryption on the Credentials page.' });
  };

  async function encryption(): Promise<Body> {
    const facts = { keys_encrypted: await savedKeys.encrypted(), readable_sign_ins: (await readableSignInNotices(savedKeys.path)).map(notice => notice.message), machine_key_folder: machineKeyFolder() };
    const status = storeStatus(dirs);
    if (status === 'absent') return { ...facts, state: 'off' };
    const { recovery } = readState(dirs);
    const locked = await whyLocked(dirs);
    return { ...facts, state: locked ? 'locked' : recovery.confirmed_at ? 'on' : 'unconfirmed', ...(locked ? { message: locked } : {}), recovery_id: recovery.recovery_id, recovery_key_files: keyFilesPresent(readState(dirs)) };
  }

  app.get('/admin/api/v1/key-files', requireAdmin, connectionsLimit, answer(async req => {
    const place = await storage();
    let state: ReturnType<typeof readState> | null = null, damaged: Body | null = null;
    try { state = storeStatus(dirs) === 'absent' ? null : readState(dirs); } catch (error) { if (!isCustodyError(error)) throw error; damaged = { state: 'unavailable', message: `${error.message} ${error.suggestion}` }; }
    const rows = state ? await listCredentials(dirs, place) : [];
    const files = rows.filter(row => row.id !== SAVED_KEYS_ID).map(row => {
      const record = state!.credentials.find(entry => entry.id === row.id)?.current;
      return { id: row.id, type: row.type, state: row.state, reason: row.reason, backed_up: row.protected, version_id: record?.version_id ?? null, size: record?.size ?? null, saved_at: record?.updated_at ?? null, fingerprint: record?.public_fingerprint ?? null };
    });
    return { csrf_token: deps.csrf(req), can_show_keys: mayShowKeys(req, deps.issuerUrl, deps.env), encryption: damaged ?? await encryption(), files };
  }, null));

  app.post('/admin/api/v1/encryption/new-recovery-key', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body, correlationId) => {
    refusePublic(req, correlationId);
    machineKeyPath(body);
    if (storeStatus(dirs) !== 'absent') throw custodyError('custody_already_initialized', 'Encryption is set up here already.');
    const key = await newRecoveryKey();
    return { recovery_id: key.id, recovery_key: key.identity };
  }));

  app.post('/admin/api/v1/encryption/confirm', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    const given: GivenKey = { key: await parseRecoveryKey(Buffer.from(text(body, 'recovery_key'))), source: 'prompt', path: null };
    if (body.recovery_id !== undefined && body.recovery_id !== given.key.id) throw custodyError('custody_recovery_mismatch', 'That is another recovery key than the one shown here. Nothing was changed.', { next: 'Paste the one you saved just now.' });
    const reopened: Notice[] = [];
    if (storeStatus(dirs) === 'absent') {
      await initWithExistingKey(dirs, { given, machineKeyPath: machineKeyPath(body), rules: await rules() });
    } else {
      if (await whyLocked(dirs)) {
        const { machine_key } = await replaceMachineKey(dirs, { given, machineKeyPath: machineKeyPath(body), rules: await rules() });
        reopened.push({ code: 'custody_machine_key_replaced', message: `The saved sign-ins open again. This computer's key is now in ${machine_key.path}. That file has to survive an update of GBrain.` });
      }
      const done = await confirmRecovery(dirs, given, await target(), await rules());
      if (done.restore_failed) throw custodyError('custody_restore_unproven', 'The key is right, but the newest backup in storage did not restore with it.', { changed: 'partial' });
      const damaged = done.damaged.length > 0 ? [{ code: 'custody_entry_damaged', message: `The key is right, but it can't open these stored files, which are damaged: ${done.damaged.join(', ')}. Bring them back from a backup with gbrain custody restore on the computer that runs GBrain, then try again.` }] : [];
      if (!done.confirmed || damaged.length > 0) return { recovery_id: given.key.id, confirmed: false, encryption: await encryption(), notices: [...reopened, ...done.notices, ...damaged] };
    }
    recordUse('recovery_confirm', []);
    await logged(req, 'set_up_encryption', `recovery-key:${given.key.id}`);
    const notices: Notice[] = [...reopened, ...await tendSavedKeys(target, 'first', vault.path)];
    return { recovery_id: given.key.id, confirmed: true, encryption: await encryption(), notices };
  }));

  app.post('/admin/api/v1/encryption/encrypt', requireAdmin, connectionsLimit, guardMutation, answer(async () => {
    requireReady();
    const notices = await tendSavedKeys(target, 'asked', vault.path);
    return { encryption: await encryption(), notices };
  }));

  app.post('/admin/api/v1/key-files', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    requireReady();
    const id = fileId(body.id), encoded = text(body, 'content_base64'), bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw invalid('The file did not arrive whole.', { detail: { field: 'content_base64' } });
    const replace = body.expected_version !== undefined;
    const type = replace ? requireVersion(readState(dirs), id, String(body.expected_version)).type : typeOf(bytes);
    // Replacing is the owner's choice on the page, which says what goes: the version before the one that is replaced now.
    const done = await putCredential(dirs, { id, type, bytes, filename: typeof body.filename === 'string' ? body.filename : null, mode: null, remote: null, file: null, replace, ...(replace ? { expectedVersion: String(body.expected_version) } : {}), acceptLoss: replace, storage: await storage(), heldElsewhere: async () => null });
    await logged(req, replace ? 'replace' : 'save', `file:${id}`);
    const notices = await autoUpload(dirs, target);
    const state = readState(dirs), record = state.credentials.find(entry => entry.id === id)?.current;
    return { id, version_id: record?.version_id ?? done.entry.version_id, backed_up: record ? summaryOf(state, record, await storage()).protected : false, notices };
  }, MAX_UPLOAD_BYTES));

  app.post('/admin/api/v1/key-files/:id/show', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body, correlationId) => {
    refusePublic(req, correlationId);
    const id = fileId(req.params.id);
    requireVersion(readState(dirs), id, String(body.expected_version));
    const read = await readCredential(dirs, id, { version: String(body.expected_version), previous: false }, null);
    try { await logSavedKeyAction(deps.engine, 'show', `file:${id}`, deps.sessionOf(req)); } catch { // silent-read-ok: refused by name; the database error can hold connection details
      throw new ConnectionProblemError(buildProblemDetails({ code: 'KEY_VIEW_NOT_LOGGED', detail: 'The file was not shown, because GBrain could not write down that you looked at it.', correlationId }));
    }
    return { id, version_id: read.record.version_id, filename: read.filename, content_base64: read.value.toString('base64') };
  }));

  app.post('/admin/api/v1/key-files/:id/remove', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    const id = fileId(req.params.id), place = await storage();
    await removeCredential(dirs, id, null, { acceptLoss: true, expect: previewRemove(dirs, id, null, true, place, String(body.expected_version)).hash, storage: place, heldElsewhere: async () => null });
    await logged(req, 'remove', `file:${id}`);
    return { id, notices: await autoUpload(dirs, target) };
  }));
}
