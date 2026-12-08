/**
 * The shadow start plan names the Postgres write capture (ship review pass 1 of the capture lane; lane-owner ruling EMBER-pgcapture-go:0205-PST:
 * every fix carries a fail-first test).
 * 1. Protects: the plan a user approves with `--yes <hash>` lists the capture's side tables and triggers on a Postgres brain whose write sample
 *    rate is above 0, so an old approval never covers them, and leaves the PGLite plan (and a rate-0 Postgres plan) without them.
 * 2. Regression it catches: a Postgres plan hash that stayed b5f21c356558c482 while the start installed triggers and tables it never named.
 *    Red on bea8ce6b24 (the head the review read).
 * 3. Existing coverage: test/shadow-writer-eligibility.test.ts reads the PGLite plan; test/rust-engine-shadow-managed-gate.serial.test.ts its hash.
 * 4. No production seam: shadowPlan is a pure function.
 */
import { describe, expect, test } from 'bun:test';
import { shadowPlan } from '../src/commands/engine-shadow.ts';

const opts = { sampleRate: 0.1, queueBound: 256 } as const;

describe('shadow start plan: the Postgres write capture', () => {
  test('a Postgres plan names the capture tables and triggers, and its hash moves off the one an old approval carried', () => {
    const { plan, hash } = shadowPlan('k', 'postgres', '/d', opts);
    expect({
      hashMoved: hash !== 'b5f21c356558c482',
      namesImages: plan.writes.some((w) => w.includes('engine_shadow_row_images')),
      namesManifest: plan.writes.some((w) => w.startsWith('/d/capture-hooks.json')),
    }).toEqual({ hashMoved: true, namesImages: true, namesManifest: true });
  });

  test('a PGLite plan, and a Postgres plan at write sample rate 0, carry no capture entry; the PGLite hash is unchanged', () => {
    const pglite = shadowPlan('k', 'pglite', '/d', opts);
    const off = shadowPlan('k', 'postgres', '/d', { ...opts, writeSampleRate: 0 });
    const names = (writes: string[]): boolean => writes.some((w) => w.includes('engine_shadow_row_images') || w.includes('capture-hooks.json'));
    expect({ pgliteHash: pglite.hash, pglite: names(pglite.plan.writes), off: names(off.plan.writes) })
      .toEqual({ pgliteHash: '86bc3e3175db215a', pglite: false, off: false });
  });
});
