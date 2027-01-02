/**
 * Where an HTTP request came from: the address, what kind of address it is, and what the client calls itself. The HTTP
 * servers set it for the length of a request and the writer of `mcp_request_log` reads it (engine-sql/telemetry.ts), so
 * every row of an HTTP caller has it, whichever handler writes the row. The command line and stdio have none.
 *
 * An address is personal data. It goes into the log and from there to the owner's admin sign-in, nowhere else: not into
 * an operation's context, a live event, an error text or a report.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';

export type ClientAddressKind = 'public' | 'tailscale' | 'private' | 'this_computer';
/** `tokenId` is set once the key is known: the id of a key made by `gbrain auth create`, whose name another key can have too. */
export interface RequestCaller { address: string | null; kind: ClientAddressKind | null; app: string | null; tokenId?: string | null }

/** The columns of `mcp_request_log` it is kept in, since v369, and since v370 the last one. */
export const CALLER_COLUMNS = ['client_address', 'client_address_kind', 'client_app', 'token_id'] as const;
const MAX_APP_CHARS = 200;
const current = new AsyncLocalStorage<RequestCaller>();

export const currentCaller = (): RequestCaller | undefined => current.getStore();
export const asCaller = <T>(caller: RequestCaller, run: () => T): T => current.run(caller, run);

/**
 * `GBRAIN_HTTP_TRUST_PROXY` as Express's `trust proxy` setting. Unset trusts a proxy on this computer only (127.0.0.0/8
 * and ::1); `0` or `false` none; `1` or `true` whoever connects, as the one proxy there is; another number that many
 * hops; anything else names the proxies (addresses, CIDR ranges, `loopback`, `linklocal`, `uniquelocal`).
 *
 * SECURITY: a count trusts every connection, so set one only where nothing but the proxy can reach gbrain. The proxy must
 * add the address it saw to X-Forwarded-For or replace the header. See SECURITY.md, "Reverse-proxy trust".
 */
export function resolveTrustProxy(env: string | undefined): string | number | boolean {
  if (env === undefined || env === '') return 'loopback';
  if (env === '0' || env === 'false') return false;
  if (env === '1' || env === 'true') return 1;
  if (/^\d+$/.test(env)) return parseInt(env, 10);
  return env;
}

/** Express's compiled `trust proxy` setting: whether `address`, `hop` steps from us, is a proxy whose word counts. */
export type TrustsProxy = (address: string, hop: number) => boolean;

/** The address as `req.ip` of Express has it: from the connection backwards, the first that isn't a trusted proxy's. */
export function forwardedAddress(connection: string | undefined, forwardedFor: string | null | undefined, trusts: TrustsProxy): string | undefined {
  if (!connection || !forwardedFor) return connection;
  const chain = [connection, ...forwardedFor.split(',').map(part => part.trim()).reverse()];
  return chain.find((address, hop) => hop === chain.length - 1 || !trusts(address, hop));
}

/** One spelling for each address: no port, no brackets, no zone, and IPv4 in IPv6 form as plain IPv4. Null if it is none. */
export function plainAddress(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim().replace(/^\[([^\]]*)\](?::\d+)?$/, '$1').replace(/^(\d+(?:\.\d+){3}):\d+$/, '$1').replace(/%.*$/, '');
  if (isIP(text) !== 6) return isIP(text) === 4 ? text : null;
  const v6 = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  return mapped ? [mapped[1]!, mapped[2]!].map(part => parseInt(part, 16)).flatMap(n => [n >> 8, n & 255]).join('.') : v6;
}

/** `address` as plainAddress gives it. */
export function addressKind(address: string): ClientAddressKind {
  if (isIP(address) === 6) {
    if (address === '::1') return 'this_computer';
    if (address.startsWith('fd7a:115c:a1e0:')) return 'tailscale';
    return /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(address) ? 'private' : 'public';
  }
  const [a, b] = address.split('.').map(Number) as [number, number];
  if (a === 127) return 'this_computer';
  if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ? 'private' : 'public';
}

/** `address` from forwardedAddress or `req.ip`; `app` is the User-Agent, where anybody can write anything. */
export function requestCaller(address: string | undefined, app: string | null | undefined): RequestCaller {
  const plain = plainAddress(address);
  return { address: plain, kind: plain === null ? null : addressKind(plain), app: app?.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_APP_CHARS) || null };
}
