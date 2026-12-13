#!/usr/bin/env bun
/**
 * Captures post-commit effect state through the real CLI-visible database.
 * Rust's known drain stop is deliberately observed, never changed. PGLite must
 * provide a positive control: after an actual MCP put_page, its queued link
 * effect must remain observable before a drain attempt and a later state must
 * be captured after the attempt.
 * Usage: bun postcommit-effects-c1.ts <repo> <home> <engine> <mcp-result> <out>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
const [repoArg, homeArg, engineKind, mcpArg, outArg] = process.argv.slice(2);
if (!repoArg || !homeArg || !engineKind || !mcpArg || !outArg) throw new Error('usage: postcommit-effects-c1.ts <repo> <home> <engine> <mcp-result> <out>');
const repo = resolve(repoArg), home = resolve(homeArg), out = resolve(outArg);
const config = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8'));
const addon = process.env.GBRAIN_RUST_ENGINE_ADDON;
if (engineKind === 'rust' && (!addon || !existsSync(addon))) throw new Error('Rust postcommit probe requires the supplied addon');
const { createEngine } = await import(`${repo}/src/core/engine-factory.ts`);
const { runPersistenceEffects } = await import(`${repo}/src/core/persistence/effects.ts`);
const mcp = JSON.parse(readFileSync(resolve(mcpArg), 'utf8'));
const put = (mcp.rows ?? []).find((row: any) => row.requested_verb === 'put_page');
const envAddon = process.env.GBRAIN_RUST_ENGINE_ADDON;
const original = process.env.GBRAIN_RUST_ENGINE_ADDON;
if (envAddon) process.env.GBRAIN_RUST_ENGINE_ADDON = envAddon;
const engine: any = await createEngine(config);
const sql = `SELECT e.id::text AS effect_id,e.kind,e.state,e.error_code,e.outcome,e.recovery IS NOT NULL AS recovering,r.id::text AS internal_request_id,r.request_id::text AS request_id,r.operation,r.slug
  FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id
  WHERE r.slug='notes/c1-effect-source' ORDER BY e.id`;
try {
  await engine.connect(config);
  const before = await engine.executeRaw(sql);
  let drain: { outcome: 'ok' | 'error'; value?: unknown; error?: { name: string; message: string } };
  try { drain = { outcome: 'ok', value: await Promise.race([runPersistenceEffects(engine, config, { hostId: randomUUID(), limit: 20 }), new Promise((_, reject) => setTimeout(() => reject(new Error('drain timeout after 30000ms')), 30_000))]) }; }
  catch (error) { const e = error instanceof Error ? error : new Error(String(error)); drain = { outcome: 'error', error: { name: e.name, message: e.message } }; }
  const after = await engine.executeRaw(sql);
  writeFileSync(out, JSON.stringify({ engine: engineKind, mcp_put_page: put ?? null, before, drain, after,
    assertion: engineKind === 'pglite'
      ? { positive_control: 'PGLite must have at least one captured effect after actual MCP put_page; report queued links before/after and drain result.' }
      : { expected_stop: "runPersistenceEffects currently calls requireLegacyPart5Sql(engine, 'hasRearmableTargets') before its pass; preserve the full refusal and show the link rows remained." },
  }, null, 2) + '\n');
} finally { await engine.disconnect().catch(() => undefined); if (original === undefined) delete process.env.GBRAIN_RUST_ENGINE_ADDON; else process.env.GBRAIN_RUST_ENGINE_ADDON = original; }
