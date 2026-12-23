/**
 * The made-up tracker behind a made-up OAuth sign-in server. Access tokens
 * and refresh tokens are random and exist only in this process. A refresh
 * token works once, as with services that replace it on every use.
 */
import { createHash, randomUUID } from 'node:crypto';
import { startTracker, type Tracker } from './tracker.ts';

export interface OAuthTracker {
  url: string;
  tracker: Tracker;
  /** Every request to the sign-in server: path, and the grant type of a token request. */
  requests: string[];
  /** Every token this server ever handed out. */
  issued: string[];
  revoked: string[];
  /** Seconds until an access token ends; null leaves it out of the answer. */
  setLifetime(seconds: number | null): void;
  /** End every access token now, without telling the client. */
  endAccess(): void;
  /** Refuse every refresh token from now on. */
  endLogins(): void;
  /** Accept token requests, but hold the answers until the returned function is called. */
  holdTokens(): () => void;
  /** Send the client to another token endpoint in the metadata. */
  setTokenEndpoint(url: string): void;
  /** Change the sign-in server's metadata. */
  setMetadata(over: Record<string, unknown>): void;
  /** Change what a token request answers. */
  setTokenAnswer(over: Record<string, unknown>): void;
  /** Answer app registrations with this error from now on. */
  refuseApps(status: number, body: string): void;
  /** The `iss` the sign-in page sends back; null leaves it out. */
  setAnswerIssuer(iss: string | null): void;
  stop(): Promise<void>;
}

export function startOAuthTracker(): OAuthTracker {
  const requests: string[] = [];
  const issued: string[] = [];
  const revoked: string[] = [];
  const access = new Set<string>();
  const refresh = new Set<string>();
  const codes = new Map<string, string>();
  let lifetime: number | null = 3600;
  let gate: Promise<void> = Promise.resolve();
  let tokenEndpoint = '';
  let metadata: Record<string, unknown> = {};
  let tokenAnswer: Record<string, unknown> = {};
  let refusal: { status: number; body: string } | undefined;
  let answerIssuer: string | null | undefined;
  const tracker = startTracker({ accepts: a => access.has(a?.replace(/^Bearer /, '') ?? '') });
  const mint = (kind: string, into: Set<string>) => { const t = `made-up-${kind}-${randomUUID()}`; into.add(t); issued.push(t); return t; };

  const http = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const base = url.origin;
      if (url.pathname === '/mcp') return fetch(tracker.url, { method: req.method, headers: req.headers, ...(req.method === 'POST' ? { body: await req.text() } : {}) });
      const form = req.method === 'POST' && url.pathname !== '/register' ? new URLSearchParams(await req.text()) : new URLSearchParams();
      requests.push([url.pathname, form.get('grant_type')].filter(Boolean).join(' '));
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: tokenEndpoint || `${base}/token`, registration_endpoint: `${base}/register`,
          revocation_endpoint: `${base}/revoke`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true, ...metadata });
      }
      if (url.pathname === '/register' && refusal) return new Response(refusal.body, { status: refusal.status });
      if (url.pathname === '/register') return Response.json({ ...await req.json(), client_id: 'made-up-client' }, { status: 201 });
      if (url.pathname === '/authorize') {
        const code = randomUUID();
        codes.set(code, url.searchParams.get('code_challenge') ?? '');
        const back = new URL(url.searchParams.get('redirect_uri')!);
        back.searchParams.set('code', code);
        back.searchParams.set('state', url.searchParams.get('state') ?? '');
        if (answerIssuer !== null) back.searchParams.set('iss', answerIssuer ?? base);
        return Response.redirect(back.href, 302);
      }
      if (url.pathname === '/token') {
        const invalid = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
        if (form.get('grant_type') === 'authorization_code') {
          const challenge = codes.get(form.get('code') ?? '');
          codes.delete(form.get('code') ?? '');
          if (!challenge || createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== challenge) return invalid();
        } else if (!refresh.delete(form.get('refresh_token') ?? '')) return invalid();
        await gate;
        return Response.json({ access_token: mint('access', access), refresh_token: mint('refresh', refresh), token_type: 'Bearer', scope: 'issues:read', ...(lifetime === null ? {} : { expires_in: lifetime }), ...tokenAnswer });
      }
      if (url.pathname === '/revoke') { revoked.push(form.get('token') ?? ''); access.clear(); return new Response(null, { status: 200 }); }
      return new Response(null, { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`, tracker, requests, issued, revoked,
    setLifetime: s => { lifetime = s; }, endAccess: () => access.clear(), endLogins: () => refresh.clear(), setTokenEndpoint: u => { tokenEndpoint = u; }, setMetadata: m => { metadata = m; }, setTokenAnswer: a => { tokenAnswer = a; }, setAnswerIssuer: i => { answerIssuer = i; }, refuseApps: (status, body) => { refusal = { status, body }; },
    holdTokens: () => { let go = () => {}; gate = new Promise(r => { go = r; }); return go; },
    stop: async () => { await http.stop(true); await tracker.stop(); },
  };
}
