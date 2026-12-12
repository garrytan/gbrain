/**
 * The Rust engine's capability floor (docs/designs/RUST_ENGINE.md "Capability gating";
 * rust/docs/store/contradictions.md): members.ts classifies every BrainEngine member, and the
 * classification must match what the engine does at runtime.
 *  - a member classed with a capability and served by no store member refuses with the typed
 *    `engine_capability_missing` error naming that exact capability, before any work runs;
 *  - a capability is reported (`capabilities()`, `hasCapability`) only when every member classed
 *    under it is served, so a caller that asks for it is never met halfway through its work;
 *  - a served member keeps its capability class: the store serves the call while the class still
 *    names the capability the member belongs to. rust/docs/store/contradictions.md names
 *    `readLastContradictionsPromptVersion` as the member that closed the `contradictions` set, so
 *    the Rust engine reports `contradictions`.
 */
import { describe, expect, test } from 'bun:test';
import { RustEngine, rustMemberCapability } from '../src/core/rust-engine.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { servedCapabilities } from '../src/core/rust-engine/store-capabilities.ts';
import { ENGINE_CAPABILITIES } from '../src/core/engine-capabilities.ts';
import { PART7B_MEMBERS } from '../src/core/rust-engine/members/part7b.ts';
import { refuseMember } from '../src/core/rust-engine/store-members/common.ts';

/**
 * `kind` and `capabilities` are own instance properties, not prototype methods, and
 * `holdSchemaMigrationLock` is deliberately undefined on the Rust engine (members.ts: a migration
 * serializes in-process, as on PGLite, and `schema` stays served). Every other `implemented`
 * member must exist at runtime.
 */
const OWN_OR_DELIBERATELY_ABSENT = new Set(['kind', 'capabilities', 'holdSchemaMigrationLock']);

describe('the Rust engine capability floor', () => {
  test('every member class is `implemented` or a known capability name', () => {
    for (const [member, cls] of Object.entries(RUST_ENGINE_MEMBERS)) {
      if (cls === 'implemented') continue;
      expect(ENGINE_CAPABILITIES, `${member} names unknown capability ${cls}`).toContain(cls);
    }
  });

  test('every `implemented` member exists at runtime, apart from the documented exceptions', () => {
    for (const [member, cls] of Object.entries(RUST_ENGINE_MEMBERS)) {
      if (cls !== 'implemented' || OWN_OR_DELIBERATELY_ABSENT.has(member)) continue;
      expect(typeof (RustEngine.prototype as unknown as Record<string, unknown>)[member], `${member} is classed implemented but has no runtime method`).toBe('function');
    }
  });

  test('a capability-classified member with no store member refuses naming that exact capability', async () => {
    const refusing = Object.entries(RUST_ENGINE_MEMBERS).filter(([m, cls]) => cls !== 'implemented' && !(m in STORE_MEMBERS));
    expect(refusing.length).toBeGreaterThan(0);
    for (const [member, cls] of refusing) {
      const call = (RustEngine.prototype as unknown as Record<string, () => Promise<unknown>>)[member]();
      await expect(call, `${member} must refuse with ${cls}`).rejects.toMatchObject({ code: 'engine_capability_missing', reason: cls });
    }
  });

  test('a reported capability has every member served, so `contradictions` reports once its set closes', () => {
    const served = servedCapabilities();
    for (const cls of served) {
      for (const [member, c] of Object.entries(RUST_ENGINE_MEMBERS)) {
        if (c !== cls) continue;
        expect(member in STORE_MEMBERS, `${member} is reported under ${cls} but no store member serves it`).toBe(true);
      }
    }
    expect(served.has('contradictions'), 'rust/docs/store/contradictions.md: every contradictions member is served, so the engine reports contradictions').toBe(true);
    for (const [member, cls] of Object.entries(RUST_ENGINE_MEMBERS)) {
      if (cls !== 'contradictions') continue;
      // The class stays `contradictions` in members.ts (the doc pins this) while the store serves
      // the call, so `rustMemberCapability` answers null for it, not the class.
      expect(member in STORE_MEMBERS, `${member} is classed contradictions and must be served`).toBe(true);
      expect(rustMemberCapability(member), `${member} is served, so no capability is missing`).toBe(null);
    }
  });

  test('every part 7b member names the capability it belongs to, so a refusal from its adapter names a real capability', () => {
    for (const member of Object.keys(PART7B_MEMBERS)) {
      const cls = (PART7B_MEMBERS as Record<string, string>)[member]!;
      expect(cls, `${member} is classed ${cls}, not a capability`).not.toBe('implemented');
      let thrown: unknown;
      try { refuseMember(member, 'a refused input'); } catch (error) { thrown = error; }
      expect(thrown, `${member}: refuseMember names the member's capability`).toMatchObject({ code: 'engine_capability_missing', reason: cls });
    }
    let twin: unknown;
    try { refuseMember('findOntologyTwin', 'a fractional fact id'); } catch (error) { twin = error; }
    expect(twin).toMatchObject({ code: 'engine_capability_missing', reason: 'facts' });
  });
});
