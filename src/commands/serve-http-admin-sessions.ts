/**
 * The owner's dashboard sign-ins. They last 24 hours and survive a restart, so they are kept in a private file beside the
 * server's other files. The file holds a SHA-256 of each session id and when it ends, which signs nobody in.
 *
 * The browser keeps the id in a cookie named after this server. Browsers share cookies between the ports of one host, so
 * two dashboards on one computer would otherwise sign each other out.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CookieOptions, NextFunction, Request, Response } from 'express';
import { atomicWriteFileSync, mkdirPrivate } from '../core/atomic-write.ts';
import { serveDir } from '../core/serve-service.ts';

export const ADMIN_SIGN_IN_MS = 24 * 60 * 60 * 1000;
/** The name before servers had their own. `POST /admin/login` still sets it for an older gbrain on another computer. */
const SHARED_COOKIE = 'gbrain_admin';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export type AdminSessions = Pick<Map<string, number>, 'has' | 'get' | 'set' | 'delete' | 'clear' | 'size'>;

export class SavedAdminSessions implements AdminSessions {
  readonly cookieName: string;
  private readonly path: string;
  private readonly signedInWith: string;
  private readonly ends = new Map<string, number>();

  /** `ownerCredential` is the hash of a credential the owner set. A new one ends every sign-in made with the old one. Null when the server makes its own at each start. */
  constructor(opts: { port: number; home?: string; ownerCredential: string | null }) {
    this.path = join(opts.home ? join(opts.home, '.gbrain', 'serve') : serveDir(), `admin-sessions-${opts.port}.json`);
    this.cookieName = `${SHARED_COOKIE}_${sha256(this.path).slice(0, 8)}`;
    this.signedInWith = opts.ownerCredential === null ? 'generated' : sha256(`sign-ins ${opts.ownerCredential}`);
    this.load();
  }

  private load(): void {
    let saved: { signed_in_with?: unknown; sessions?: unknown };
    try { saved = JSON.parse(readFileSync(this.path, 'utf8')); } catch { return; } // silent-read-ok: without a readable file the owner signs in again
    // Otherwise its sign-ins would work again once the server gets its earlier credential back.
    if (saved?.signed_in_with !== this.signedInWith) return this.save();
    if (typeof saved.sessions !== 'object' || saved.sessions === null) return;
    const now = Date.now();
    for (const [hash, ends] of Object.entries(saved.sessions)) {
      if (/^[0-9a-f]{64}$/.test(hash) && typeof ends === 'number' && ends > now && ends <= now + ADMIN_SIGN_IN_MS) this.ends.set(hash, ends);
    }
  }

  /** A file that can't be written must not bring back a sign-in that was ended, so then there is none. */
  private save(): void {
    const now = Date.now();
    for (const [hash, ends] of this.ends) if (ends <= now) this.ends.delete(hash);
    try {
      mkdirPrivate(dirname(this.path));
      atomicWriteFileSync(this.path, `${JSON.stringify({ signed_in_with: this.signedInWith, sessions: Object.fromEntries(this.ends) })}\n`, { mode: 0o600 });
    } catch (error) {
      console.error(`[admin] the dashboard's sign-ins could not be saved (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}); they end when this server restarts`);
      try { rmSync(this.path, { force: true }); } catch { console.error(`[admin] delete ${this.path} yourself, or a sign-in that was ended works again after a restart`); }
    }
  }

  get size(): number { return this.ends.size; }
  has(id: string): boolean { return this.ends.has(sha256(id)); }
  get(id: string): number | undefined { return this.ends.get(sha256(id)); }
  set(id: string, ends: number): this & Map<string, number> { this.ends.set(sha256(id), ends); this.save(); return this as never; }
  delete(id: string): boolean { const was = this.ends.delete(sha256(id)); if (was) this.save(); return was; }
  clear(): void { this.ends.clear(); this.save(); }

  /** Every reader of the shared name gets this server's own cookie when the browser sent one. */
  readonly readOwnCookie = (req: Request, res: Response, next: NextFunction): void => {
    const cookies = req.cookies as Record<string, string> | undefined, own = cookies?.[this.cookieName];
    res.locals.adminSignIns = [cookies?.[SHARED_COOKIE], own];
    if (cookies && own) cookies[SHARED_COOKIE] = own;
    next();
  };
}

type Ctx = { adminSessions: AdminSessions; adminCookie: (req: Request, maxAge: number) => CookieOptions };
const ownName = (sessions: AdminSessions): string => sessions instanceof SavedAdminSessions ? sessions.cookieName : SHARED_COOKIE;

/** Ends what this browser is signed in with: a login link leaves the shared cookie of an earlier sign-in as it was. */
function endSignInsOfThisBrowser(ctx: Ctx, req: Request, res: Response): void {
  const sent = (res.locals.adminSignIns ?? [(req.cookies as Record<string, string> | undefined)?.[SHARED_COOKIE]]) as unknown[];
  for (const id of sent) if (typeof id === 'string') ctx.adminSessions.delete(id);
}

/** Signs this browser in for 24 hours. `alsoShared` keeps the old cookie name working for programs that look for it. */
export function startAdminSession(ctx: Ctx, req: Request, res: Response, alsoShared: boolean): void {
  const id = randomBytes(32).toString('hex'), own = ownName(ctx.adminSessions);
  endSignInsOfThisBrowser(ctx, req, res);
  ctx.adminSessions.set(id, Date.now() + ADMIN_SIGN_IN_MS);
  for (const name of alsoShared ? new Set([SHARED_COOKIE, own]) : [own]) res.cookie(name, id, ctx.adminCookie(req, ADMIN_SIGN_IN_MS));
}

/** Signs this browser out and leaves the others signed in. */
export function endAdminSession(ctx: Ctx, req: Request, res: Response): void {
  endSignInsOfThisBrowser(ctx, req, res);
  const { maxAge: _none, ...options } = ctx.adminCookie(req, 0);
  for (const name of new Set([SHARED_COOKIE, ownName(ctx.adminSessions)])) res.clearCookie(name, options);
}
