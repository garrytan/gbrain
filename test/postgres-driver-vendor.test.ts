import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import postgres from '#postgres';
import pkg from '../package.json';

describe('vendored Postgres driver packaging', () => {
  test('all supported imports use checked-in source, not node_modules patch installation', () => {
    expect(pkg.imports['#postgres']).toEqual({
      types: './vendor/postgres/types/index.d.ts',
      require: './vendor/postgres/cjs/src/index.js',
      default: './vendor/postgres/src/index.js',
    });
    expect('postgres' in pkg.dependencies).toBe(false);
    expect('patchedDependencies' in pkg).toBe(false);
    expect(import.meta.resolve('#postgres')).toContain('/vendor/postgres/src/index.js');
    expect(createRequire(import.meta.url).resolve('#postgres')).toContain('/vendor/postgres/cjs/src/index.js');
    expect(typeof postgres).toBe('function');
    expect(typeof createRequire(import.meta.url)('#postgres')).toBe('function');
  });

  test('preserves pinned upstream metadata and actual license', () => {
    const upstream = JSON.parse(readFileSync(new URL('../vendor/postgres/package.json', import.meta.url), 'utf8'));
    expect(upstream.name).toBe('postgres');
    expect(upstream.version).toBe('3.4.9');
    expect(upstream.license).toBe('Unlicense');
    expect(readFileSync(new URL('../vendor/postgres/UNLICENSE', import.meta.url), 'utf8')).toContain('free and unencumbered software');
  });

  test('all shipped runtime exports carry the cancellation ownership patch', () => {
    for (const path of ['src', 'cjs/src', 'cf/src']) {
      const index = readFileSync(new URL(`../vendor/postgres/${path}/index.js`, import.meta.url), 'utf8');
      expect(index).toContain('async function reserve({ signal } = {})');
      expect(index).toContain('sql.discard = reservation.discard');
      expect(index).toContain('completed.cancelPromise');
      expect(index).toContain('return poisoned(c)');
      expect(index).toContain('cancelActive(query, resolve, reject, Math.min(delay * 2, 1000))');
      expect(index).toContain('function ondesync(c, info)');
      const connection = readFileSync(new URL(`../vendor/postgres/${path}/connection.js`, import.meta.url), 'utf8');
      expect(connection).not.toContain('while (sent.length && (query = sent.shift()) && (query.active = true, query.cancelled))');
      expect(connection).toContain('} else if (query.cancelled) {');
      expect(connection).toContain('function answersStatement(xs, x)');
    }
  });

  test('#6543: all three shipped copies carry the A1 close reset, the A2 build-failure pipelining gate and the A7 parameter index (offline; update-postgres.sh --check is the networked proof)', () => {
    for (const path of ['src', 'cjs/src', 'cf/src']) {
      const connection = readFileSync(new URL(`../vendor/postgres/${path}/connection.js`, import.meta.url), 'utf8');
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
      const types = readFileSync(new URL(`../vendor/postgres/${path}/types.js`, import.meta.url), 'utf8');
      expect(types).toContain('(parameter $');
    }
    expect(readFileSync(new URL('../vendor/postgres/types/index.d.ts', import.meta.url), 'utf8')).toContain('parameter?: number');
  });

  test('#6543: all three shipped copies carry the A4 per-statement age cap and the A6 recovery hooks (offline)', () => {
    for (const path of ['src', 'cjs/src', 'cf/src']) {
      const connection = readFileSync(new URL(`../vendor/postgres/${path}/connection.js`, import.meta.url), 'utf8');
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
      const index = readFileSync(new URL(`../vendor/postgres/${path}/index.js`, import.meta.url), 'utf8');
      expect(index).toContain("'inflight_timeout', 'inflight_max', 'inflight_grace'");
      expect(index).toContain('inflight_over_budget_ms:');
      expect(index).toContain('onrecoveryfailed: o.onrecoveryfailed,');
    }
    const types = readFileSync(new URL('../vendor/postgres/types/index.d.ts', import.meta.url), 'utf8');
    expect(types).toContain('inflight_max: number | null;');
    expect(types).toContain("reason: 'age' | 'idle'; budget_ms: number");
  });

  test('GST-5004: all three shipped copies carry TLS 1.3 floor, MD5 refusal, SCRAM-SHA-256-PLUS, and client security param stripping (offline)', () => {
    const indexPaths = [
      '../vendor/postgres/src/index.js',
      '../vendor/postgres/cjs/src/index.js',
      '../vendor/postgres/cf/src/index.js',
    ];
    const connPaths = [
      '../vendor/postgres/src/connection.js',
      '../vendor/postgres/cjs/src/connection.js',
      '../vendor/postgres/cf/src/connection.js',
    ];
    for (const rel of indexPaths) {
      const index = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(index).toContain('function parseSecurityOptions(');
      expect(index).toContain('clientSecurityOptions.has(k)');
      expect(index).toContain('ssl_min_protocol_version');
      expect(index).toContain('allow_md5_auth');
    }
    for (const rel of connPaths) {
      const connection = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(connection).toContain("minVersion: ssl_min_protocol_version || 'TLSv1.3'");
      expect(connection).toContain('POSTGRES_MD5_AUTH_REFUSED');
      expect(connection).toContain('POSTGRES_CHANNEL_BINDING_REQUIRED');
      expect(connection).toContain('SCRAM-SHA-256-PLUS');
      expect(connection).toContain('function tlsServerEndPointHash(');
    }
    const types = readFileSync(new URL('../vendor/postgres/types/index.d.ts', import.meta.url), 'utf8');
    expect(types).toContain("'verify-ca'");
    expect(types).toContain("ssl_min_protocol_version?: 'TLSv1.2' | 'TLSv1.3';");
    expect(types).toContain('allow_md5_auth?: boolean;');
  });

  test('GST-6165: all three shipped copies guard reserve/begin against busy sockets, support signal-cancelled begin, and move discarded reservations to ended immediately', () => {
    for (const path of ['src', 'cjs/src', 'cf/src']) {
      const index = readFileSync(new URL(`../vendor/postgres/${path}/index.js`, import.meta.url), 'utf8');
      expect(index).toContain(', executed = false');
      expect(index).toContain('if (executed && claimsConnection(queries.peek(first)))');
      expect(index).toMatch(/if \(claimsConnection\(query\)\)\n\s+return\n\n\s+for \(let c; queries\.statements && \(c = pipelineTarget\(\)\);\)/);
      expect(index).toContain('return !!(query.reserve || query.options && query.options.onexecute)');
      expect(index).toContain('const signal = typeof options === \'object\' && options ? options.signal : null');
      expect(index).toContain('c.queue !== ended && move(c, ended)');
      expect(index).toContain('if (query.cancelled)');
      expect(index).toContain('if (!executed)');
      const connection = readFileSync(new URL(`../vendor/postgres/${path}/connection.js`, import.meta.url), 'utf8');
      expect(connection).toContain('if (!reserving && (query || terminated))');
    }
  });
});
