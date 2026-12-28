/**
 * Card payments over HTTP. The owner's side is part of the Credentials page and needs the web admin session. The page of
 * one purchase, `/pay/<id>`, needs none: its address is a 128-bit secret, it can only be answered with the owner's
 * passkey, and the owner often opens it from a chat on a phone that isn't signed in.
 *
 * No route takes or returns a card number: a card arrives encrypted on the phone and leaves encrypted for the browser.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Express, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { ProblemDetails } from '../core/creds/problem-details.ts';
import { credentialId, FileVaultBackend, type CredentialVault } from '../core/creds/vault.ts';
import { connectAside, type ConnectBrowser } from '../core/payments/aside.ts';
import { explain, NOTE, tell } from '../core/payments/messages.ts';
import { CardPayments, checkoutUrl, moneyText, PaymentRefused } from '../core/payments/payments.ts';
import { passkeyPublicKey, type Assertion } from '../core/payments/passkey.ts';
import type { SealedCard } from '../core/payments/shared.ts';
import { PaymentFiles, type Purchase } from '../core/payments/store.ts';
import { builtPage } from './serve-http-spa.ts';

type Body = Record<string, unknown>;
export interface PaymentsDeps {
  requireAdmin: RequestHandler;
  connectionsLimit: RequestHandler;
  guardMutation: RequestHandler;
  vault: CredentialVault;
  /** Replaces the Aside connection in tests. */
  connect?: ConnectBrowser;
  watchMs?: number;
  csrf: (req: Request) => string;
  readBody: (req: Request, correlationId: string, maxBytes: number) => Promise<{ ok: true; body: Body } | { ok: false; problem: ProblemDetails }>;
  sendProblem: (res: Response, problem: ProblemDetails) => void;
  setSecurityHeaders: (res: Response, correlationId: string) => void;
  log: (line: string) => void;
}

const TOKEN_ID = credentialId('aside', 'payments');
const ENCODED = /^[A-Za-z0-9_-]+$/;

/** A field that has to be base64url or another short text. Whatever else arrives is refused, a card number in the clear included. */
function encoded(body: Body, field: string, max = 4096): string {
  const value = body[field];
  if (typeof value !== 'string' || value.length > max || !ENCODED.test(value)) throw new PaymentRefused('invalid');
  return value;
}
const part = (body: Body, field: string): Body => { const value = body[field]; if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PaymentRefused('invalid'); return value as Body; };

export function mountPayments(app: Express, deps: PaymentsDeps): CardPayments | null {
  const { requireAdmin, connectionsLimit, guardMutation, vault } = deps;
  if (!(vault instanceof FileVaultBackend)) return null; // the card is a file beside the vault
  const files = new PaymentFiles(join(dirname(vault.path), 'payments'));
  const token = async (): Promise<string | null> => { const saved = await vault.get(TOKEN_ID); return saved?.secret.token ?? null; };
  const payments = new CardPayments({ files, connect: deps.connect ?? connectAside, token, log: deps.log, watchMs: deps.watchMs });
  const pageLimit = rateLimit({ windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false });

  const answer = (run: (req: Request, body: Body, res: Response) => Promise<Body> | Body, reads = false): RequestHandler => async (req, res) => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const send = (status: number, payload: Body): void => { deps.setSecurityHeaders(res, correlationId); res.status(status).type('application/json; charset=utf-8').send(JSON.stringify(payload)); };
    try {
      const read = reads ? { ok: true as const, body: {} } : await deps.readBody(req, correlationId, 16 * 1024);
      if (!read.ok) return deps.sendProblem(res, read.problem);
      send(200, await run(req, read.body, res));
    } catch (error) {
      const code = error instanceof PaymentRefused ? error.code : 'failed';
      deps.log(`[payments] ${correlationId} ${code}`);
      send(code === 'not_found' ? 404 : code === 'invalid' ? 400 : code === 'failed' ? 500 : 409, { code, message: code === 'not_found' ? 'There is no such purchase.' : code === 'invalid' ? 'The request was not complete. Nothing was changed.' : explain(code) });
    }
  };

  // Whoever asked for a purchase has its link too. The pictures and the shop's own words come from the owner's own signed-in
  // browser, so they are only for the browser he saved the card with.
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex'), viewerCookie = `gbrain_pay_${sha256(files.dir).slice(0, 8)}`;
  const ownersBrowser = (req: Request): boolean => { const sent = (req.cookies as Record<string, unknown> | undefined)?.[viewerCookie], card = files.card(); return typeof sent === 'string' && card !== null && sha256(sent) === card.viewer_sha256; };

  const receipt = (purchase: Purchase): Body => ({
    id: purchase.id, status: purchase.status, message: tell(purchase), shop: purchase.snapshot?.shop ?? new URL(purchase.url).origin, item: purchase.item, total: moneyText(purchase.amount_minor, purchase.currency),
    found_total: purchase.found_minor === null ? null : moneyText(purchase.found_minor, purchase.currency), card_last4: purchase.card_last4, requested_at: purchase.requested_at, approved_at: purchase.approved_at, changed_at: purchase.changed_at,
    shop_says: purchase.shop_says ?? null, order_number: purchase.order_number ?? null, pictures: (['before', 'after'] as const).filter(which => files.picture(purchase.id, which) !== null),
  });
  const overview = async (req: Request): Promise<Body> => {
    const card = files.card(), settings = files.settings();
    return { csrf_token: deps.csrf(req), enabled: settings.enabled, card: card && { last4: card.last4, saved_at: card.saved_at, origin: card.origin }, new_salt: randomBytes(32).toString('base64url'),
      browser: { url: settings.browser_url, token_saved: await vault.get(TOKEN_ID) !== null }, purchases: files.purchases().slice(0, 30).map(receipt) };
  };

  app.get('/admin/api/v1/payments', requireAdmin, connectionsLimit, answer(overview, true));
  app.post('/admin/api/v1/payments/card', requireAdmin, connectionsLimit, guardMutation, answer((req, body, res) => {
    const last4 = String(body.last4 ?? ''), origin = String(req.headers.origin ?? ''), viewer = randomBytes(32).toString('base64url'), public_key = encoded(body, 'public_key', 400);
    if (!/^\d{4}$/.test(last4) || !checkoutUrl(origin) || !passkeyPublicKey(public_key)) throw new PaymentRefused('invalid');
    files.saveCard({ version: 1, last4, credential_id: encoded(body, 'credential_id', 1400), public_key, origin, prf_salt: encoded(body, 'prf_salt', 64), iv: encoded(body, 'iv', 32), data: encoded(body, 'data', 2048), saved_at: new Date().toISOString(), viewer_sha256: sha256(viewer) });
    res.cookie(viewerCookie, viewer, { httpOnly: true, sameSite: 'strict', secure: origin.startsWith('https:'), path: '/pay', maxAge: 400 * 86_400_000 });
    return overview(req);
  }));
  app.post('/admin/api/v1/payments/card/remove', requireAdmin, connectionsLimit, guardMutation, answer(req => { files.removeCard(); return overview(req); }));
  app.post('/admin/api/v1/payments/switch', requireAdmin, connectionsLimit, guardMutation, answer((req, body) => {
    if (typeof body.enabled !== 'boolean') throw new PaymentRefused('invalid');
    files.saveSettings({ ...files.settings(), enabled: body.enabled });
    return overview(req);
  }));
  app.post('/admin/api/v1/payments/browser', requireAdmin, connectionsLimit, guardMutation, answer(async (req, body) => {
    const url = checkoutUrl(String(body.url ?? '')), given = body.token;
    if (!url || (given !== undefined && (typeof given !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(given)))) throw new PaymentRefused('invalid');
    if (given) await vault.put({ id: TOKEN_ID, provider: 'aside', kind: 'bearer', client_ref: 'byo', secret: { token: given }, meta: { account: 'payments', connected_at: new Date().toISOString(), saved_as: 'gbrain' } });
    files.saveSettings({ ...files.settings(), browser_url: url.href });
    return overview(req);
  }));

  const idOf = (req: Request): string => String(req.params.id ?? '');
  const view = (purchase: Purchase): Body => {
    const card = files.card(), { snapshot } = purchase, others = files.purchases().filter(entry => entry.id !== purchase.id && (entry.snapshot?.shop ?? new URL(entry.url).origin) === (snapshot?.shop ?? new URL(purchase.url).origin));
    // Whoever asked holds this link too, so of another agent's purchases it only says that one is unclear.
    const own = others.filter(entry => entry.requested_by === purchase.requested_by), open = (entry: Purchase): boolean => entry.status === 'unknown' || entry.status === 'bank';
    return { ...receipt(purchase), code: purchase.code, pay_button: purchase.pay_button, first_time: !own.some(entry => entry.status === 'confirmed'), unclear: own.filter(open).slice(0, 3).map(receipt), unclear_elsewhere: others.some(entry => open(entry) && !own.includes(entry)),
      ...(purchase.status === 'ready' && snapshot && card ? { snapshot, notes: snapshot.notes.map(note => NOTE[note]), card: { last4: card.last4, credential_id: card.credential_id, prf_salt: card.prf_salt, iv: card.iv, data: card.data } } : {}) };
  };
  const existing = (req: Request): Purchase => { const purchase = files.purchase(idOf(req)); if (!purchase) throw new PaymentRefused('not_found'); return purchase; };

  app.get('/pay/:id', pageLimit, async (_req, res) => {
    const html = await builtPage('pay.html');
    deps.setSecurityHeaders(res, randomUUID());
    if (html) res.type('text/html; charset=utf-8').send(html); else res.status(404).send('This page is not part of this install.');
  });
  app.get('/pay/:id/state', pageLimit, answer(req => view(existing(req)), true));
  // The browser is only opened by the page itself. A chat app that fetches the link for a preview starts nothing.
  app.post('/pay/:id/open', pageLimit, guardMutation, answer(async req => view(await payments.prepare(existing(req).id))));
  app.post('/pay/:id/approve', pageLimit, guardMutation, answer((req, body) => {
    const yes = part(body, 'assertion'), box = part(body, 'sealed');
    const assertion: Assertion = { credential_id: encoded(yes, 'credential_id'), client_data: encoded(yes, 'client_data'), authenticator_data: encoded(yes, 'authenticator_data'), signature: encoded(yes, 'signature') };
    const sealed: SealedCard = { key: encoded(box, 'key', 64), iv: encoded(box, 'iv', 32), data: encoded(box, 'data') };
    return view(payments.approve(existing(req).id, assertion, sealed).purchase);
  }));
  app.post('/pay/:id/decline', pageLimit, guardMutation, answer(async req => view(await payments.decline(existing(req).id))));
  app.post('/pay/:id/look', pageLimit, guardMutation, answer(async req => view(await payments.lookAgain(existing(req).id))));
  app.get('/pay/:id/picture/:which', pageLimit, (req, res) => {
    const which = req.params.which === 'after' ? 'after' : 'before', image = ownersBrowser(req) && files.purchase(idOf(req)) ? files.picture(idOf(req), which) : null;
    deps.setSecurityHeaders(res, randomUUID());
    if (image) res.type(image[0] === 0x89 ? 'image/png' : image[0] === 0x52 ? 'image/webp' : 'image/jpeg').send(image); else res.status(404).end();
  });
  app.get('/pay/:id/shop-says', pageLimit, (req, res) => {
    const purchase = ownersBrowser(req) ? files.purchase(idOf(req)) : null, says = purchase?.status === 'unknown' ? files.shopSays(purchase.id) : null;
    deps.setSecurityHeaders(res, randomUUID());
    if (says) res.type('text/plain; charset=utf-8').send(says); else res.status(404).end();
  });
  return payments;
}
