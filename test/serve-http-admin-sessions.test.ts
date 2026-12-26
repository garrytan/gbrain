/**
 * The owner's dashboard sign-in: it lasts 24 hours, survives a restart, ends with Log out or a new owner credential, and
 * the file that keeps it signs nobody in.
 */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequireAdmin, mountAdminApi, mountAdminLogin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { ADMIN_SIGN_IN_MS, SavedAdminSessions } from '../src/commands/serve-http-admin-sessions.ts';
import { mountOwnerLoginLinks } from '../src/commands/serve-http-oauth.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';

const OWNER = 'made-up-owner-credential';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const DAY = 24 * 60 * 60 * 1000;
let home: string;
let servers: Server[];
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'admin-sessions-')); servers = []; });
afterEach(async () => {
  setSystemTime();
  for (const server of servers) await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
});
const folder = () => join(home, '.gbrain', 'serve');
const sessions = (credential: string | null = OWNER, port = 3131) => new SavedAdminSessions({ port, home, ownerCredential: credential && hash(credential) });

async function start(adminSessions: SavedAdminSessions): Promise<string> {
  const app = express();
  app.use(cookieParser(), adminSessions.readOwnCookie);
  const ctx = { adminSessions, bootstrapHash: hash(OWNER), adminLimits: createAdminLimiters(), requireAdmin: createRequireAdmin(adminSessions), sseClients: new Set(), magicLinkNonces: new Map(), consumedNonces: new Set(), oauthProvider: { grants: { hasPending: () => false } }, issuerUrl: new URL('http://127.0.0.1:3131'), mcpResourceUrl: new URL('http://127.0.0.1:3131/mcp'),
    adminCookie: (_req: unknown, maxAge: number) => ({ httpOnly: true, sameSite: 'strict', secure: false, maxAge, path: '/admin' }) } as unknown as ServeHttpContext;
  mountAdminLogin(app, ctx);
  mountOwnerLoginLinks(app, ctx);
  mountAdminApi(app, ctx);
  app.get('/admin/probe', ctx.requireAdmin, (_req, res) => { res.json({ ok: true }); });
  const server = await new Promise<Server>(resolve => { const made = app.listen(0, '127.0.0.1', () => resolve(made)); });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const login = async (base: string) => {
  const res = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: OWNER }) });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie();
};
const pair = (cookie: string) => cookie.split(';')[0]!;
const status = async (base: string, cookie: string) => (await fetch(`${base}/admin/probe`, { headers: { cookie } })).status;

test('a sign-in lasts 24 hours and still works after the server restarts', async () => {
  const before = sessions();
  const set = await login(await start(before));
  expect(set).toHaveLength(2);
  for (const cookie of set) expect(cookie).toMatch(/Max-Age=86400;.*Path=\/admin;.*HttpOnly;.*SameSite=Strict/);
  expect(ADMIN_SIGN_IN_MS).toBe(DAY);

  const base = await start(sessions());
  for (const cookie of set) expect(await status(base, pair(cookie))).toBe(200);
  setSystemTime(new Date(Date.now() + DAY - 60_000));
  expect(await status(base, pair(set[0]!))).toBe(200);
  setSystemTime(new Date(Date.now() + 120_000));
  expect(await status(base, pair(set[0]!))).toBe(401);
  expect(sessions().size).toBe(0);
});

test('the file is private and holds nothing that signs anyone in', async () => {
  const set = await login(await start(sessions()));
  const [name] = readdirSync(folder());
  const file = join(folder(), name!);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const text = readFileSync(file, 'utf8'), id = pair(set[0]!).split('=')[1]!;
  for (const secret of [id, OWNER, hash(OWNER)]) expect(text).not.toContain(secret);
  const base = await start(sessions());
  for (const stored of Object.keys(JSON.parse(text).sessions)) expect(await status(base, `gbrain_admin=${stored}`)).toBe(401);
});

test('Log out ends this sign-in for good and leaves the others', async () => {
  const base = await start(sessions());
  const mine = pair((await login(base))[0]!), other = pair((await login(base))[0]!);
  const out = await fetch(`${base}/admin/api/sign-out`, { method: 'POST', headers: { cookie: mine } });
  expect([out.status, await out.json()]).toEqual([200, { signed_out: true }]);
  expect(out.headers.getSetCookie()).toHaveLength(2);
  for (const cookie of out.headers.getSetCookie()) expect(cookie).toMatch(/^gbrain_admin\w*=;.*Path=\/admin;.*Expires=Thu, 01 Jan 1970/);
  expect([await status(base, mine), await status(base, other)]).toEqual([401, 200]);
  const again = await start(sessions());
  expect([await status(again, mine), await status(again, other)]).toEqual([401, 200]);
  expect((await fetch(`${again}/admin/api/sign-out-everywhere`, { method: 'POST', headers: { cookie: other } })).status).toBe(200);
  expect(await status(await start(sessions()), other)).toBe(401);
});

test('a new owner credential ends every sign-in made with the old one, and one the server makes itself does not', async () => {
  const cookie = pair((await login(await start(sessions())))[0]!);
  expect(await status(await start(sessions('another made-up credential')), cookie)).toBe(401);
  expect(await status(await start(sessions(null)), cookie)).toBe(401);
  rmSync(folder(), { recursive: true });
  const generated = pair((await login(await start(sessions(null))))[0]!);
  expect(await status(await start(sessions(null)), generated)).toBe(200);
});

test('signing in again, also by a sign-in link, ends the older sign-in of this browser, and Log out leaves none behind', async () => {
  const live = sessions(), base = await start(live);
  const jar = new Map<string, string>();
  const keep = (cookies: string[]) => { for (const cookie of cookies) { const [name, value] = pair(cookie).split('=') as [string, string]; jar.set(name, value); } };
  const all = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const byLink = async () => {
    const made = await fetch(`${base}/admin/api/issue-magic-link`, { method: 'POST', headers: { authorization: `Bearer ${OWNER}` } });
    const link = await fetch(`${base}/admin/auth/${new URL((await made.json() as { url: string }).url).pathname.split('/').pop()}`, { headers: { cookie: all() }, redirect: 'manual' });
    keep(link.headers.getSetCookie());
  };
  const other = pair((await login(base))[0]!);
  keep(await login(base));
  const first = all();
  await byLink();
  expect([live.size, await status(base, first), await status(base, all())]).toEqual([2, 401, 200]);
  await byLink();
  expect(live.size).toBe(2);
  await fetch(`${base}/admin/api/sign-out`, { method: 'POST', headers: { cookie: all() } });
  expect([live.size, await status(base, all()), await status(base, other)]).toEqual([1, 401, 200]);
});

test('Log out also ends an older sign-in the browser kept under the shared name', async () => {
  const live = sessions(), base = await start(live);
  const [shared, own] = [pair((await login(base))[0]!), pair((await login(base))[1]!)];
  await fetch(`${base}/admin/api/sign-out`, { method: 'POST', headers: { cookie: `${shared}; ${own}` } });
  expect([live.size, await status(base, shared), await status(base, own)]).toEqual([0, 401, 401]);
});

test('going back to an earlier owner credential does not bring its sign-ins back', async () => {
  const cookie = pair((await login(await start(sessions())))[0]!);
  await start(sessions('another made-up credential'));
  expect(await status(await start(sessions()), cookie)).toBe(401);
});

test('two servers on one computer do not sign each other out', async () => {
  const one = await start(sessions(OWNER, 3131)), two = await start(sessions(OWNER, 3132));
  const jar = new Map<string, string>();
  for (const base of [one, two]) for (const cookie of await login(base)) { const [name, value] = pair(cookie).split('=') as [string, string]; jar.set(name, value); }
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  expect(jar.size).toBe(3);
  expect([await status(one, cookie), await status(two, cookie)]).toEqual([200, 200]);
});

test('a file that is damaged, stretched or cannot be written signs nobody in', async () => {
  const cookie = pair((await login(await start(sessions())))[0]!);
  const file = join(folder(), readdirSync(folder())[0]!), good = JSON.parse(readFileSync(file, 'utf8'));
  for (const bad of ['', '{', 'null', '[]', JSON.stringify({ ...good, sessions: null }), JSON.stringify({ ...good, sessions: { [Object.keys(good.sessions)[0]!]: Date.now() + 2 * DAY } })]) {
    writeFileSync(file, bad);
    expect([bad, await status(await start(sessions()), cookie)]).toEqual([bad, 401]);
  }
  writeFileSync(file, JSON.stringify(good));
  const live = sessions();
  chmodSync(folder(), 0o500);
  try { if (process.getuid?.() !== 0) { live.clear(); expect(live.size).toBe(0); } } finally { chmodSync(folder(), 0o700); }
});
