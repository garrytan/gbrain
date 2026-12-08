/**
 * The A1 lock (multi-user lane L3, slice S4; coordinator ruling EMBER-L3-S4-plan, 2026-11-28): S4 serves retrieval reads
 * to a remote caller at in-process parity (ruling Q1-B). For the rows of
 * test/fixtures/served-member-lists/a1-arg-guards.tsv the scope comes from arguments the client chose and no server guard
 * checks them, which is safe only while every principal the brain server admits has the owner's floor. S4 makes no
 * per-user security claim; per-user access must not lift while a1-arg-guards.tsv has rows.
 *
 * 1. Protects: while the file has any row, the served wire admits only owner-floor principals, and an HTTP session runs
 *    only under the store's own grant and record:
 *    - the protocol v3 network admission (served/auth.ts authenticateToken) refuses every principal that is not a listed
 *      owner token with read, write and admin and no narrowing, and the principal it returns has the owner floor (never
 *      a remote floor, never a store-built record);
 *    - the principal kinds are the two owner kinds, the engine swap's probe token (the session lets it make only the
 *      `readPersistenceBrainId` call, no row here) and the member key; the member key is the only principal built with a
 *      remote floor, and served/auth.ts refuses it `member_wire_closed` before it is built while
 *      MEMBER_KEYS_ON_SERVED_WIRE is false (test/rust-served-auth-union.test.ts runs that refusal); no other served
 *      module builds a remote floor or a store-built record;
 *    - a multi-user HTTP session opens only for a live key bound to an enabled member of a brain with a live owner
 *      member, and every call runs under the grant and caller record the store builds for that member, never a scope
 *      the client sent (principal-session.ts; the member gate and its revalidation in
 *      rust/crates/gbrain-store/src/scope.rs; test/rust-principal-session.serial.test.ts runs the gate on a real store).
 *      That path never reads the a1-arg-guards.tsv members with client-chosen scope arguments.
 *    Every row is a served remote read with no page-id guard, names its hazard in one line, and the rows are sorted and
 *    unique.
 * 2. Fails on: a change that admits a non-owner principal on the served wire (an OAuth client, a narrowed or unlisted
 *    token, a member key past the closed wire, a remote floor or a store-built record outside the member key) or opens an
 *    HTTP session without the store's member gate, while the file has rows; a row for a member that is not served
 *    or that a page-id guard already checks; a row with no hazard.
 * 3. Seam: the bearer check and the owner list are injected into authenticateToken (no brain is opened); the other
 *    checks read the source files as they are.
 *
 * The hand reads (coordinator ruling EMBER-L3-a1-hand, 2026-11-28): the members of OWNER_IPC_REMOTE_HAND_READS also take
 * scope arguments the client chose (a remote getPage with `excludePrivate: false` returned a private page's text). The
 * lock also holds while any hand read has no class in test/fixtures/served-member-lists/a1-hand-reads.tsv. A class comes
 * only from evidence:
 *  - `store-guarded`: the store applies the caller's policy whatever the flag; the evidence names a test file that reads
 *    the member with the flag missing and false;
 *  - `server-pinned`: a server guard (served/remote-member-policy.ts or served/remote-arg-scope.ts) sets its scope;
 *  - `denied`: the member left the hand list for OWNER_IPC_REMOTE_DENY;
 *  - `a1 row`: the member is a row of the A1 pin file, which keeps the lock on.
 * The remote list must stay exactly the hand list and the typed additions (a new remote-reachable list fails here until
 * it is classified too).
 *
 * Pending rows (coordinator ruling EMBER-L3-g1-split:1727-PST): a row whose hazard starts `pending (owner <lane>, due
 * <date>): ` names a typed read whose server guard is owed. A pending row is an open hazard: it keeps the lock on, its
 * member has no server guard (no ARG_SCOPES entry in served/remote-arg-scope.ts, no page-id guard), and while any
 * pending row exists the multi-user switch stays default-off (served multi-user is opt-in only).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { authenticateToken } from '../src/core/rust-engine/served/auth.ts';
import { OWNER_IPC_REMOTE_DENY, OWNER_IPC_REMOTE_HAND_READS, OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { rustMultiuserConfigOn, rustMultiuserFromEnv, rustMultiuserOfBrain } from '../src/core/rust-engine/multiuser-switch.ts';

const ROOT = join(import.meta.dir, '..');
const PIN_FILE = 'test/fixtures/served-member-lists/a1-arg-guards.tsv';
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

const lines = read(PIN_FILE).split('\n').filter(line => line !== '' && !line.startsWith('#'));
const [header, ...body] = lines;
const rows = body.map(line => { const [member = '', hazard = '', ...rest] = line.split('\t'); return { member, hazard: hazard.trim(), extra: rest.length }; });

const HAND_FILE = 'test/fixtures/served-member-lists/a1-hand-reads.tsv';
const HAND_CLASSES = ['store-guarded', 'server-pinned', 'denied', 'a1 row'];
const handLines = read(HAND_FILE).split('\n').filter(line => line !== '' && !line.startsWith('#'));
const [handHeader, ...handBody] = handLines;
const handRows = handBody.map(line => { const [member = '', cls = '', evidence = '', ...rest] = line.split('\t'); return { member, cls, evidence: evidence.trim(), extra: rest.length }; });
const handClass = new Map(handRows.map(r => [r.member, r.cls]));
const unclassified = [...OWNER_IPC_REMOTE_HAND_READS].filter(m => !HAND_CLASSES.includes(handClass.get(m) ?? '')).sort();
const locked = rows.length > 0 || unclassified.length > 0;

/** The members the page-id guard table of served/remote-member-policy.ts checks (read from its source). */
function pageIdGuarded(): Set<string> {
  const src = read('src/core/rust-engine/served/remote-member-policy.ts');
  const start = src.indexOf('const PAGE_ID_GUARDS');
  const end = src.indexOf('\n};', start);
  if (start < 0 || end < 0) throw new Error('the PAGE_ID_GUARDS table was not found in served/remote-member-policy.ts');
  return new Set([...src.slice(start, end).matchAll(/^\s+(\w+):/gm)].map(m => m[1]!));
}

/** A record initializer is exempt only when the entire expression is the null literal. */
function buildsRecord(source: string): boolean {
  const file = ts.createSourceFile('served.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
      && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === 'record') {
      if (!ts.isPropertyAssignment(node) || node.initializer.kind !== ts.SyntaxKind.NullKeyword) found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test('the record-build exemption accepts only a complete null initializer, not its prefix or type syntax', () => {
  expect(buildsRecord('const x = { record: null };')).toBe(false);
  expect(buildsRecord('type X = { record: CallerAccess };')).toBe(false);
  for (const value of ['someRecord', 'null ?? x', 'null || x', 'condition ? null : x', '(null ?? x)', 'makeRecord()', 'record']) {
    expect(buildsRecord(`const x = { record: ${value} };`)).toBe(true);
  }
  expect(buildsRecord('const record = someRecord; const x = { record };')).toBe(true);
});

describe('the A1 pin file', () => {
  test('has the header, and each row is a served remote read with no page-id guard and a one-line hazard', () => {
    expect(header).toBe('member\thazard');
    const guarded = pageIdGuarded();
    const bad = rows.flatMap(r => [
      ...(OWNER_IPC_REMOTE_READS.has(r.member) ? [] : [`${r.member}: not a served remote read`]),
      ...(guarded.has(r.member) ? [`${r.member}: a page-id guard already checks it`] : []),
      ...(r.hazard === '' ? [`${r.member}: no hazard`] : []),
      ...(r.extra > 0 ? [`${r.member}: more than two columns`] : []),
    ]);
    expect(bad).toEqual([]);
    const names = rows.map(r => r.member);
    expect(names).toEqual([...new Set(names)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });
});

/** The members the server's argument-scope table (ARG_SCOPES of served/remote-arg-scope.ts) guards (read from its source). */
function argScoped(): Set<string> {
  const src = read('src/core/rust-engine/served/remote-arg-scope.ts');
  const start = src.indexOf('const ARG_SCOPES');
  const end = src.indexOf('\n};', start);
  if (start < 0 || end < 0) throw new Error('the ARG_SCOPES table was not found in served/remote-arg-scope.ts');
  return new Set([...src.slice(start, end).matchAll(/^\s+(\w+):/gm)].map(m => m[1]!));
}

const PENDING = /^pending \(owner L\d+[a-z]?, due (\d{4}-\d{2}-\d{2})\): \S/;
const pendingRows = rows.filter(r => r.hazard.startsWith('pending'));

describe('pending rows of the A1 pin file', () => {
  test('each names its owner and due date, and its member has no server guard yet', () => {
    const scoped = argScoped();
    const guarded = pageIdGuarded();
    const bad = pendingRows.flatMap(r => [
      ...(PENDING.test(r.hazard) && !Number.isNaN(Date.parse(PENDING.exec(r.hazard)![1]!)) ? [] : [`${r.member}: not "pending (owner L<n>, due YYYY-MM-DD): <hazard>"`]),
      ...(scoped.has(r.member) || guarded.has(r.member) ? [`${r.member}: pending, but a server guard names it (drop "pending" with the proof)`] : []),
    ]);
    expect(bad).toEqual([]);
  });

  test('a pending row is open: it keeps the lock on', () => {
    if (pendingRows.length === 0) return;
    expect(locked).toBe(true);
  });

  test('multi-user stays default-off while any pending row exists', async () => {
    if (pendingRows.length === 0) return;
    expect({ env: rustMultiuserFromEnv({}), config: rustMultiuserConfigOn(null), brain: await rustMultiuserOfBrain({ getConfig: async () => null }, {}) })
      .toEqual({ env: false, config: false, brain: false });
  });
});

describe('the hand-read class file', () => {
  const pinRows = new Set(rows.map(r => r.member));
  const guardSource = ['src/core/rust-engine/served/remote-member-policy.ts', 'src/core/rust-engine/served/remote-arg-scope.ts']
    .map(rel => { try { return read(rel); } catch { return ''; } }).join('\n').replace(/^\s*(\*|\/\/).*$/gm, '');

  test('the remote list is exactly the hand list and the typed additions, so a new remote-reachable list must be classified', () => {
    const src = read('src/core/rust-engine/owner-ipc/routes.ts');
    expect(src).toContain('export const OWNER_IPC_REMOTE_READS: ReadonlySet<string> = new Set([...OWNER_IPC_REMOTE_HAND_READS, ...OWNER_IPC_REMOTE_TYPED_READS]);');
  });

  test('every hand read has a class (the lock stays on until each has one)', () => {
    expect(unclassified).toEqual([]);
  });

  test('each class row has its evidence, and the rows are sorted and unique', () => {
    expect(handHeader).toBe('member\tclass\tevidence');
    const bad = handRows.flatMap(r => {
      const why: string[] = [];
      if (!HAND_CLASSES.includes(r.cls)) why.push(`${r.member}: unknown class "${r.cls}"`);
      if (r.evidence === '') why.push(`${r.member}: no evidence`);
      if (r.extra > 0) why.push(`${r.member}: more than three columns`);
      const handOrDenied = OWNER_IPC_REMOTE_HAND_READS.has(r.member) || Object.hasOwn(OWNER_IPC_REMOTE_DENY, r.member);
      if (!handOrDenied) why.push(`${r.member}: neither a hand read nor denied`);
      if (r.cls === 'a1 row' && !pinRows.has(r.member)) why.push(`${r.member}: class a1 row, but no row in ${PIN_FILE}`);
      if (r.cls === 'denied' && (!Object.hasOwn(OWNER_IPC_REMOTE_DENY, r.member) || OWNER_IPC_REMOTE_READS.has(r.member))) why.push(`${r.member}: class denied, but still a remote read or not on OWNER_IPC_REMOTE_DENY`);
      if (r.cls === 'server-pinned' && !new RegExp(`(^\\s+${r.member}:)|('${r.member}')`, 'm').test(guardSource)) why.push(`${r.member}: class server-pinned, but no server guard names it`);
      if (r.cls === 'store-guarded') {
        const file = r.evidence.split(/\s/)[0]!;
        let text = '';
        try { text = read(file); } catch { /* missing */ }
        if (!file.startsWith('test/') || !text.includes(r.member) || !/excludePrivate:\s*false/.test(text)) why.push(`${r.member}: class store-guarded, but ${file} does not read it with excludePrivate false`);
      }
      return why;
    });
    expect(bad).toEqual([]);
    const names = handRows.map(r => r.member);
    expect(names).toEqual([...new Set(names)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });
});

describe('while the A1 pin file has rows or a hand read has no class, only the owner is admitted', () => {
  const OWNER = 'owner-token-id';
  const ownerInfo = { principal: { kind: 'legacy_token', id: OWNER }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false };
  const admit = (info: Record<string, unknown>) => authenticateToken({} as never, 'presented-token', {
    verify: async () => info, ownerIds: async () => new Set([OWNER]), ownerExpiries: async () => new Map(),
  });
  const codeOf = (p: Promise<unknown>) => p.then(() => 'admitted', (e: unknown) => String((e as { reason?: string; code?: string }).reason ?? (e as { code?: string }).code));

  test('the v3 network admission refuses every principal that is not a listed, unnarrowed owner token', async () => {
    if (!locked) return; // the lock holds while the pin file has rows or a hand read has no class
    const refusals: Record<string, Record<string, unknown>> = {
      oauth_client: { ...ownerInfo, principal: { kind: 'oauth_client', id: OWNER } },
      unlisted_token: { ...ownerInfo, principal: { kind: 'legacy_token', id: 'someone-else' } },
      read_only: { ...ownerInfo, scopes: ['read'] },
      no_admin: { ...ownerInfo, scopes: ['read', 'write'] },
      source_grant: { ...ownerInfo, hasSourceGrant: true },
      other_source: { ...ownerInfo, sourceId: 'team' },
      allowed_sources: { ...ownerInfo, allowedSources: ['default'] },
      member_bound: { ...ownerInfo, member: { id: 'alice-example', groups: [] } },
      slug_fence: { ...ownerInfo, boundSlugPrefixes: ['notes/'] },
      takes_holders: { ...ownerInfo, takesHoldersAllowList: ['world'] },
      min_trust: { ...ownerInfo, minTrust: 'high' },
      allowed_operations: { ...ownerInfo, allowedOperations: ['search'] },
    };
    const got: Record<string, string> = {};
    for (const [name, info] of Object.entries(refusals)) got[name] = await codeOf(admit(info));
    expect(got).toEqual(Object.fromEntries(Object.keys(refusals).map(name => [name, 'token_not_owner'])));
    const owner = await admit(ownerInfo);
    expect({ kind: owner.kind, floorRemote: owner.floorRemote, record: owner.record }).toEqual({ kind: 'owner_token', floorRemote: false, record: undefined });
  });

  test('the principal kinds are the two owner kinds, the gated probe kind and the wire-closed member kind, and only the member key builds a remote floor', () => {
    if (!locked) return; // the lock holds while the pin file has rows or a hand read has no class
    // The two owner kinds plus the engine swap's probe token. The probe kind is not a retrieval caller: the session
    // refuses every call but `readPersistenceBrainId`, and every transaction, before it runs, and that one call's
    // a1-arg-guards.tsv row is the host-identity row (no page data). A new kind, or a probe gate that stops guarding calls or transactions, fails here.
    const auth = read('src/core/rust-engine/served/auth.ts');
    expect(auth).toContain("kind: 'local_owner' | 'owner_token' | 'probe_token' | 'member_token';");
    // The member key (ruling A1): the wire stays closed while this lock holds, and the closed-wire refusal comes before
    // the member principal is built. Opening the wire, or moving the build above the refusal, fails here.
    expect(auth).toContain('export const MEMBER_KEYS_ON_SERVED_WIRE = false;');
    const wireGuard = "if (!(deps.memberWire ?? (() => MEMBER_KEYS_ON_SERVED_WIRE))()) throw servedAuthRefused('member_wire_closed', null);";
    const memberBuild = "return { kind: 'member_token', key: `member_token:${principal.kind}:${principal.id}`, floorRemote: true, record, claim, grant,";
    const memberFn = auth.slice(auth.indexOf('async function memberPrincipal('), auth.indexOf('export async function recheckToken('));
    expect(memberFn.indexOf(wireGuard)).toBeGreaterThan(-1);
    expect(memberFn.indexOf(memberBuild)).toBeGreaterThan(memberFn.indexOf(wireGuard));
    expect(auth.split(memberBuild).length).toBe(2);
    expect(auth).toContain("export const PROBE_TOKEN_MEMBER = 'readPersistenceBrainId';");
    expect(auth).toContain("const allowed = kind === 'call' && member === PROBE_TOKEN_MEMBER && frame.txn === undefined && frame.access === undefined;");
    expect(auth).toContain("return { kind: 'probe_token', key: `probe_token:${principal.id}`, floorRemote: false, expiresAt };");
    const session = read('src/core/rust-engine/served/session.ts');
    expect(session).toContain('probeCallRefusal(principal!, kind, member, frame)');
    expect(session).toContain("probeCallRefusal(principal, 'txn', 'transaction', frame)");
    // The multi-user trunk's A1 pin lists the probe's one member as a hand read with no server guard: it reads the
    // host's brain id, no page data. Pin that row as it is, so the probe gate never reaches a member that reads pages.
    const probeRow = rows.find(r => r.member === 'readPersistenceBrainId');
    expect(probeRow === undefined ? null : probeRow.hazard).toBe('host brain id, no page data; one remote read: the A1 swap probe token\'s only allowed call');
    const dir = 'src/core/rust-engine/served';
    // The member key's one build, in auth.ts only, is the only remote floor; every other served module is scanned whole.
    // The literal `record: null` (a held-hit row with no row, remote-hit-scope.ts) builds no record and is the one exemption.
    const stripped = (f: string, text: string) => f === 'auth.ts' ? text.split(memberBuild).join('') : text;
    const hits = readdirSync(join(ROOT, dir)).filter(f => f.endsWith('.ts'))
      .filter(f => /floorRemote:\s*true/.test(stripped(f, read(`${dir}/${f}`).replace(/^\s*(\*|\/\/).*$/gm, ''))) || buildsRecord(stripped(f, read(`${dir}/${f}`))));
    expect(hits).toEqual([]);
  });

  test('a multi-user HTTP session opens only through the store\'s member gate, and each call runs under the store\'s grant and record', () => {
    if (!locked) return; // the lock holds while the pin file has rows or a hand read has no class
    // The session admits any enabled member's live key (multi-user mode only), but never a scope the client sent: the
    // grant is the store-verified token row, each call is revalidated first, and the caller record is the store's own.
    const session = read('src/core/rust-engine/principal-session.ts');
    expect(session).toContain("if (!storeMultiuser(store)) throw denied('reason=multiuser_off');");
    expect(session).toContain('handle = String((await brain.mintScope(bearer) as { handle: string }).handle);');
    expect(session).toContain('row = await brain.scopeGrant(handle) as Record<string, unknown>;');
    expect(session.split(/\brow\s*=(?!=)/).length).toBe(2); // the store's token row is the only value row takes
    expect(session).toContain('const grant = grantFromTokenRow(row as never);');
    expect(session).toContain('try { await brain.checkScope(handle); } catch (error) { released ||= storeDropped(error); asDenied(error, `reason=revalidate member=${member}`); }');
    // Only the store's refusal drops the session in the store; on a store fault release() must still free it.
    expect(session).toContain("try { return (error as { code?: unknown } | null)?.code === 'permission_denied'; } catch { return false; }");
    // run() admits the member before anything else, then builds the store's record.
    const runFn = session.slice(session.indexOf('async run<T>(member: string, opts: SessionCallOptions, fn: () => Promise<T>): Promise<T> {'), session.indexOf('release() {'));
    expect(runFn.indexOf('await admit(member);')).toBeGreaterThan(-1);
    expect(runFn.indexOf('record = await brain.scopeCallerRecord(handle, {')).toBeGreaterThan(runFn.indexOf('await admit(member);'));
    expect(runFn.indexOf('const result = await withoutCallerAccess(')).toBeGreaterThan(runFn.indexOf('record = await brain.scopeCallerRecord(handle, {'));
    // The store's check runs again once the call ends, before its result is returned (a key moved mid-call withholds it).
    const recheck = runFn.indexOf('try { await brain.checkScope(handle); } catch (error) { released ||= storeDropped(error); asMoved(error, opts.readOnly); }');
    expect(recheck).toBeGreaterThan(runFn.indexOf('const result = await withoutCallerAccess('));
    expect(runFn.indexOf('return result;')).toBeGreaterThan(recheck);
    expect(session).toContain('record = await brain.scopeCallerRecord(handle, {');
    expect(session).toContain('const result = await withoutCallerAccess(() => withCallerAccess(record as Partial<CallerAccess>,');
    const scope = read('rust/crates/gbrain-store/src/scope.rs');
    expect(scope).toContain('let owner = store.live_owner_member()?.ok_or_else(refused)?;');
    expect(scope.split('if !store.member_is_active(principal.member_id.as_deref())? {').length).toBe(3); // admit and revalidate
    expect(scope).toContain('if store.live_owner_member()?.as_deref() != Some(owner_member.as_str()) {');
  });
});
