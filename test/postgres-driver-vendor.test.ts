import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import postgres from '#postgres';
import pkg from '../package.json';

const index = readFileSync(new URL('../vendor/postgres/src/index.js', import.meta.url), 'utf8');
const connection = readFileSync(new URL('../vendor/postgres/src/connection.js', import.meta.url), 'utf8');
const types = readFileSync(new URL('../vendor/postgres/types/index.d.ts', import.meta.url), 'utf8');

describe('vendored Postgres driver packaging', () => {
  test('the private import resolves to a single checked-in ESM driver', () => {
    expect(pkg.imports['#postgres']).toEqual({
      types: './vendor/postgres/types/index.d.ts',
      default: './vendor/postgres/src/index.js',
    });
    expect('postgres' in pkg.dependencies).toBe(false);
    expect('patchedDependencies' in pkg).toBe(false);
    const entry = fileURLToPath(import.meta.resolve('#postgres'));
    expect(entry).toBe(fileURLToPath(new URL('../vendor/postgres/src/index.js', import.meta.url)));
    expect(typeof postgres).toBe('function');
    const load = createRequire(import.meta.url);
    expect(load.resolve('#postgres')).toBe(entry);
    expect(load('#postgres').default).toBe(postgres);
  });

  test('preserves pinned upstream metadata and actual license', () => {
    const upstream = JSON.parse(readFileSync(new URL('../vendor/postgres/package.json', import.meta.url), 'utf8'));
    expect(upstream.name).toBe('postgres');
    expect(upstream.version).toBe('3.4.9');
    expect(upstream.license).toBe('Unlicense');
    expect(upstream.main).toBe('src/index.js');
    expect(upstream.exports).toEqual({ types: './types/index.d.ts', default: './src/index.js' });
    expect(upstream.files).toEqual(['/src', '/types']);
    expect(readFileSync(new URL('../vendor/postgres/UNLICENSE', import.meta.url), 'utf8')).toContain('free and unencumbered software');
  });

  test('the driver fences cancellation and routes pipelined queries', () => {
    expect(index).toContain('async function reserve({ signal } = {})');
    expect(index).toContain('sql.discard = reservation.discard');
    expect(index).toContain('completed.cancelPromise');
    expect(index).toContain('return poisoned(c)');
    expect(index).toContain('cancelActive(query, resolve, reject, Math.min(delay * 2, 1000))');
    expect(index).toContain('function ondesync(c, info)');
    expect(index).toContain('function pipelineTarget()');
    expect(connection).not.toContain('while (sent.length && (query = sent.shift()) && (query.active = true, query.cancelled))');
    expect(connection).toContain('} else if (query.cancelled) {');
    expect(connection).toContain('function answersStatement(xs, x)');
  });

  test('#6543: reset on close, gate build failures and report the parameter index', () => {
    // A1: a closed socket's ErrorResponse and partial result never reach the replacement connection's first statement.
    expect(connection).toContain('query = errorResponse = results = null');
    expect(connection).toContain('result = new Result()');
    // A2: a build failure obeys max_pipeline and onexecute (stock: `write(Unbuildable)` then `return true`); onexecute runs only after build.
    expect(connection).toContain('let mayPipeline = !q.options.onexecute');
    expect(connection).toMatch(/build\(q\)\n\s+mayPipeline = mayPipeline \|\| q\.options\.onexecute\(connection\)/);
    expect(connection).toMatch(/return write\(Unbuildable\)\n\s+&& sent\.length < max_pipeline\n\s+&& mayPipeline/);
    expect(connection).not.toMatch(/write\(Unbuildable\)\n\s+return true/);
    // A7: onbuilderror names the undefined parameter.
    expect(connection).toContain("statementText(q), error && error.parameter)");
    const typeSource = readFileSync(new URL('../vendor/postgres/src/types.js', import.meta.url), 'utf8');
    expect(typeSource).toContain('(parameter $');
    expect(types).toContain('parameter?: number');
  });

  test('#6543: per-statement age cap and recovery hooks', () => {
    // A4: a second clock received bytes never restart, budgets derived per statement from its declared statement_timeout.
    expect(connection).toContain("ageTimer = budgetTimer('age')");
    expect(connection).toContain('query && (received += x.length, inflightTimer.start())');
    expect(connection).toMatch(/mayPipeline = mayPipeline \|\| q\.options\.onexecute\(connection\)\n\s+noteBudget\(q\)/);
    expect(connection).toContain("const reason = kind === 'age' && received > 0 ? 'age' : 'idle'");
    expect(connection).toContain('function statementTimeoutChanges(text, parameters)');
    expect(connection).toContain('x[5] === 73 && !sent.length && (localBudget = undefined)');
    // A6: an incident marks the connection; the next completed startup reports recovered, a failed one recovery_failed.
    expect(connection).toContain("recovering = recovering || 'stuck'");
    expect(connection).toContain("recovering = recovering || 'desync'");
    expect(connection).toContain("(query || sent.length) && (recovering = recovering || 'closed')");
    expect(connection).toContain('options.onrecovered && options.onrecovered({ connection: id, cause })');
    expect(connection).toContain('initial && recovering && recoveryFailed(err)');
    expect(index).toContain("'inflight_timeout', 'inflight_max', 'inflight_grace'");
    expect(index).toContain('inflight_over_budget_ms:');
    expect(index).toContain('onrecoveryfailed: o.onrecoveryfailed,');
    expect(types).toContain('inflight_max: number | null;');
    expect(types).toContain("reason: 'age' | 'idle'; budget_ms: number");
  });

  test('GST-5004: TLS 1.3 floor, MD5 refusal, SCRAM-SHA-256-PLUS and client security parameter stripping', () => {
    expect(index).toContain('function parseSecurityOptions(');
    expect(index).toContain('clientSecurityOptions.has(k)');
    expect(index).toContain('ssl_min_protocol_version');
    expect(index).toContain('allow_md5_auth');
    expect(connection).toContain("minVersion: ssl_min_protocol_version || 'TLSv1.3'");
    expect(connection).toContain('POSTGRES_MD5_AUTH_REFUSED');
    expect(connection).toContain('POSTGRES_CHANNEL_BINDING_REQUIRED');
    expect(connection).toContain('SCRAM-SHA-256-PLUS');
    expect(connection).toContain('function tlsServerEndPointHash(');
    expect(types).toContain("'verify-ca'");
    expect(types).toContain("ssl_min_protocol_version?: 'TLSv1.2' | 'TLSv1.3';");
    expect(types).toContain('allow_md5_auth?: boolean;');
  });

  test('GST-6165: reserve/begin avoid busy sockets, begin accepts a signal and discarded reservations end immediately', () => {
    expect(index).toContain(', executed = false');
    expect(index).toContain('if (executed && claimsConnection(queries.peek()))');
    expect(index).toMatch(/queries\.push\(query\)\n\s+claimsConnection\(query\) \|\| dispatch\(\)/);
    expect(index).toContain('return !!(query.reserve || query.options && query.options.onexecute)');
    expect(index).toContain('const signal = typeof options === \'object\' && options ? options.signal : null');
    expect(index).toContain('c.queue !== ended && move(c, ended)');
    expect(index).toContain('if (query.cancelled)');
    expect(index).toContain('if (!executed)');
    expect(connection).toContain('if (!reserving && (query || terminated))');
  });
});
