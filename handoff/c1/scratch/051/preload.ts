import { appendFileSync } from 'node:fs';
const repo = process.env.C1_PROBE_REPO!;
const trace = process.env.C1_PROBE_TRACE!;
let active = 'startup', seq = 0, stdin = '';
function log(event: Record<string, unknown>) { appendFileSync(trace, JSON.stringify({ n: ++seq, active, ...event }) + '\n'); }
function errorValue(e: any) { return { code: e?.code, message: e?.message, stack: e?.stack }; }
const stdinEmit = process.stdin.emit;
process.stdin.emit = function(event: any, ...args: any[]) {
 if (event === 'data') {
  stdin += args[0].toString();
  let i: number;
  while ((i = stdin.indexOf('\n')) !== -1) {
    const line = stdin.slice(0, i); stdin = stdin.slice(i + 1);
    try { const x = JSON.parse(line); if (x.method === 'tools/call') { active = `${x.params.name}:${x.id}`; log({ kind: 'mcp-input', tool: x.params.name, args: x.params.arguments }); } } catch {}
  }
 }
 return stdinEmit.call(this, event, ...args);
} as any;
const originalFetch = globalThis.fetch;
globalThis.fetch = function(input: any, init?: any) {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  log({ kind: 'fetch', origin: u.origin });
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('051 cleanroom refuses non-loopback fetch');
  return originalFetch(input, init);
} as typeof fetch;
function wrap(proto: any, layer: string) {
  if (!proto) return;
  let count = 0;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name)!;
    if (name === 'constructor' || typeof d.value !== 'function' || name.startsWith('_')) continue;
    const f = d.value;
    const fn = function(this: any, ...args: any[]) {
      if (layer === 'engine' && name === 'connect' && !this.__c1caps) {
        Object.defineProperty(this, '__c1caps', { value: true });
        const caps = this.capabilities, has = caps.has;
        caps.has = function(c: any) {
          const result = has.call(caps, c);
          const stack = new Error('capability-check').stack;
          if (stack?.includes('requireLegacyPart5Sql')) log({ kind: 'guard', capability: c, result, stack });
          return result;
        };
      }
      const specific = /^(relationExists|executeRaw.*|clearQueryCache)$/.test(name)
        ? { args: args.map(x => typeof x === 'string' ? x : Array.isArray(x) ? '[params omitted]' : typeof x) }
        : {};
      log({ kind: layer, method: name, ...specific });
      try {
        const result = f.apply(this, args);
        if (result && typeof result.then === 'function') return result.then((v: any) => v, (e: any) => { log({ kind: 'failure', layer, method: name, error: errorValue(e) }); throw e; });
        return result;
      } catch (e) { log({ kind: 'failure', layer, method: name, error: errorValue(e) }); throw e; }
    };
    try { Object.defineProperty(proto, name, { ...d, value: fn }); count++; }
    catch (e) { log({ kind: 'instrumentation-failure', layer, method: name, error: errorValue(e) }); }
  }
  log({ kind: 'wrapped', layer, methods: count });
}
const dlopen = process.dlopen;
process.dlopen = function(module: any, path: any, ...rest: any[]) {
  const result = dlopen.call(process, module, path, ...rest);
  log({ kind: 'addon-loaded', path });
  wrap(module.exports.Brain?.prototype, 'native');
  return result;
} as any;
if (process.env.C1_PROBE_ENGINE === 'rust') {
  const { RustEngine } = await import(`${repo}/src/core/rust-engine.ts`);
  wrap(RustEngine.prototype, 'engine');
} else {
  const { PGLiteEngine } = await import(`${repo}/src/core/pglite-engine.ts`);
  wrap(PGLiteEngine.prototype, 'engine');
}
const { semanticResultCacheAvailable } = await import(`${repo}/src/core/search/query-cache.ts`);
log({ kind: 'semantic-cache-available', result: semanticResultCacheAvailable() });
