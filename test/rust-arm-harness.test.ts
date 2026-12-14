/**
 * The Rust arm's own check (test/engine-parity/harness.ts `checkRustArm`) must not let a case pass for the wrong reason.
 * These tests feed it fabricated outcomes: the honest ones pass, and the two false passes the first version allowed
 * (a refusal caught earlier excusing an unrelated failure, and a divergence row excusing any thrown error) now fail.
 */
import { describe, expect, test } from 'bun:test';
import { CASE_RAISED, checkRustArm, recordingEngine, type RustCase, type RustTally } from './engine-parity/harness.ts';
import { DIVERGENCE_NORMALIZERS, readDivergences, rustMemberCapability, rustRefusal } from './engine-parity/rust-arm.ts';

// A member the store serves, and one it does not (its capability is what a refusal must name). The refused member is
// raw SQL, which the Rust store never serves, so a lane that adds a capability does not move it.
const SERVED = 'getPage';
const REFUSED = 'executeRaw';

function refusal(capability: string, member?: string, what?: string): Error {
  return Object.assign(new Error(`refused: ${capability}`), {
    code: 'engine_capability_missing', reason: capability,
    ...(member === undefined ? {} : { detail: `member=${member}${what ? ` (${what})` : ''} capability=${capability} outcome=none written=nothing` }),
  });
}

function tally(): RustTally { return { compared: 0, refused: 0, diverged: 0 }; }

/** A case whose `member` call raises `error` through a recorded engine, the way a real member call does. */
function raisedByMember<T>(member: string, error: Error | null, over: Partial<RustCase<T>> = {}): RustCase<T> {
  const calls = new Set<string>();
  const refusals: unknown[] = [];
  const engine = recordingEngine({ [member]: async () => { if (error) throw error; return 'ok'; } } as never, calls, refusals) as unknown as Record<string, () => Promise<unknown>>;
  return rustCase({ calls, refusals, run: () => engine[member]!() as Promise<T>, reference: { backend: 'pglite', value: 'ok' as T }, ...over });
}

function rustCase<T>(over: Partial<RustCase<T>> & { run: () => Promise<T> }): RustCase<T> {
  return {
    name: 'case', opts: { methods: [SERVED] as never }, calls: new Set([SERVED]), refusals: [],
    reference: { backend: 'pglite', value: undefined as T }, divergence: undefined, ...over,
  };
}

const row = (normalizer: string) => ({ file: 'f', name: 'case', normalizer, reason: 'why' });

describe('the Rust arm check', () => {
  test('the capability names the tests rely on exist', () => {
    expect(rustRefusal(SERVED)).toBeNull();
    expect(rustRefusal(REFUSED)).not.toBeNull();
    expect(rustRefusal('listCatalogForeignKeys')).toBe('raw_sql');
  });

  test('an equal answer passes and is counted equal', async () => {
    const t = tally();
    await checkRustArm(rustCase({ run: async () => ({ a: 1 }), reference: { backend: 'pglite', value: { a: 1 } } }), t);
    expect(t).toEqual({ compared: 1, refused: 0, diverged: 0 });
  });

  test('a different answer without a row fails', async () => {
    await expect(checkRustArm(rustCase({ run: async () => ({ a: 2 }), reference: { backend: 'pglite', value: { a: 1 } } }), tally())).rejects.toThrow();
  });

  test('ending on the typed refusal of a reached capability passes and is counted refused', async () => {
    const capability = rustMemberCapability(REFUSED)!;
    const t = tally();
    await checkRustArm(raisedByMember(REFUSED, refusal(capability), { opts: { methods: [REFUSED] as never } }), t);
    expect(t).toEqual({ compared: 0, refused: 1, diverged: 0 });
  });

  test('FALSE PASS 1: a refusal caught earlier no longer excuses a different failure', async () => {
    const capability = rustMemberCapability(REFUSED)!;
    const t = tally();
    await expect(checkRustArm(rustCase({
      opts: { methods: [REFUSED] as never }, calls: new Set([REFUSED]),
      refusals: [refusal(capability)], // the case caught this one and carried on ...
      run: async () => { throw new Error('something unrelated broke'); }, // ... and then failed for another reason
    }), t)).rejects.toThrow('something unrelated broke');
    expect(t).toEqual({ compared: 0, refused: 0, diverged: 0 });
  });

  test('a case that caught a refusal and then returned a value does not pass either', async () => {
    // a served member declined one option (the refusal names its own capability), and the case carried on
    const capability = rustMemberCapability(SERVED)!;
    await expect(checkRustArm(rustCase({
      refusals: [refusal(capability)],
      run: async () => 'ok', reference: { backend: 'pglite', value: 'ok' },
    }), tally())).rejects.toThrow();
  });

  describe('a served member that refuses its own capability', () => {
    const own = rustMemberCapability(SERVED)!;
    // The refusal is raised by a recorded call of the served member, as a real engine call raises it.
    const declined = (declines: unknown, error: Error | null) => raisedByMember(SERVED, error, { opts: { methods: [SERVED] as never, declines } as never });
    // The refusal is thrown by the case itself: no recorded call raised it.
    const thrownByCase = (declines: unknown, error: Error) => rustCase({
      opts: { methods: [SERVED] as never, declines } as never, refusals: [],
      run: async () => { throw error; }, reference: { backend: 'pglite', value: 'ok' },
    });

    test('its own capability no longer excuses a refusal nobody listed (a served method that starts refusing must fail)', async () => {
      const t = tally();
      await expect(checkRustArm(declined(undefined, refusal(own, SERVED)), t)).rejects.toThrow('declines');
      expect(t).toEqual({ compared: 0, refused: 0, diverged: 0 });
    });

    test('a refusal of one option excuses only that option of that member', async () => {
      const t = tally();
      await checkRustArm(declined([{ member: SERVED, option: 'filter' }], refusal(own, SERVED, 'option filter')), t);
      expect(t).toEqual({ compared: 0, refused: 1, diverged: 0 });
      await expect(checkRustArm(declined([{ member: SERVED, option: 'filter' }], refusal(own, SERVED, 'option other')), tally())).rejects.toThrow('declines');
      await expect(checkRustArm(declined([{ member: SERVED, option: 'filter' }], refusal(own, SERVED)), tally())).rejects.toThrow('declines');
      await expect(checkRustArm(declined([{ member: 'putPage', option: 'filter' }], refusal(own, SERVED, 'option filter')), tally())).rejects.toThrow('declines');
    });

    test('a listed refusal the case no longer raises fails, so a stale entry cannot linger', async () => {
      await expect(checkRustArm(declined([{ member: SERVED, option: 'filter' }], null), tally())).rejects.toThrow('no longer');
    });

    test('a refusal from a member the store does not serve is excused by its own capability, as before', async () => {
      const t = tally();
      const calls = new Set<string>([SERVED]);
      const refusals: unknown[] = [];
      const engine = recordingEngine({ [REFUSED]: async () => { throw refusal(rustMemberCapability(REFUSED)!, REFUSED); } } as never, calls, refusals) as unknown as Record<string, () => Promise<unknown>>;
      await checkRustArm(rustCase({ opts: { methods: [SERVED, REFUSED] as never }, calls, refusals, run: () => engine[REFUSED]!() }), t);
      expect(t).toEqual({ compared: 0, refused: 1, diverged: 0 });
    });

    test('a refusal that describes itself instead of naming a member is held to the call that raised it', async () => {
      const described = Object.assign(refusal(own), {
        detail: `member=a store the engine does not model (with a reason) capability=${own} outcome=none written=nothing`,
      });
      const calls = new Set<string>();
      const refusals: unknown[] = [];
      const engine = recordingEngine({ [SERVED]: async () => { throw described; } } as never, calls, refusals);
      const run = () => (engine as unknown as Record<string, () => Promise<unknown>>)[SERVED]!();
      const listed = { member: SERVED, option: 'a store the engine does not model (with a reason)' };
      await expect(checkRustArm(rustCase({ opts: { methods: [SERVED] as never }, calls, refusals, run }), tally())).rejects.toThrow('declines');
      const t = tally();
      await checkRustArm(rustCase({ opts: { methods: [SERVED] as never, declines: [listed] }, calls, refusals, run }), t);
      expect(t).toEqual({ compared: 0, refused: 1, diverged: 0 });
    });

    test('a refusal the case threw itself, or a member of a store the call handed out refused, must be listed too', async () => {
      const own_ = rustMemberCapability(SERVED)!;
      const thrown = Object.assign(refusal(own_), { detail: `member=a stop the case marks (why) capability=${own_} outcome=none written=nothing` });
      await expect(checkRustArm(thrownByCase(undefined, thrown), tally())).rejects.toThrow('declines');
      const t = tally();
      await checkRustArm(thrownByCase([{ member: CASE_RAISED, option: 'a stop the case marks (why)' }], thrown), t);
      expect(t).toEqual({ compared: 0, refused: 1, diverged: 0 });
      // A member of a store the call handed out: raised by a recorded handle call, it keeps the member it names.
      const handed = () => {
        const calls = new Set<string>(['persistenceUpkeepStore']);
        const refusals: unknown[] = [];
        const store = { nextScanSlug: async () => { throw refusal(rustMemberCapability('persistenceUpkeepStore')!, 'nextScanSlug'); } };
        const engine = recordingEngine({ persistenceUpkeepStore: async () => store } as never, calls, refusals) as unknown as { persistenceUpkeepStore: () => Promise<typeof store> };
        return (declines: unknown) => rustCase({ opts: { methods: [SERVED] as never, declines } as never, calls, refusals, run: async () => (await engine.persistenceUpkeepStore()).nextScanSlug() });
      };
      await expect(checkRustArm(handed()(undefined), tally())).rejects.toThrow('declines');
      await checkRustArm(handed()([{ member: 'nextScanSlug', option: '(none)' }]), t);
      expect(t.refused).toBe(2);
    });

    test('a served member that raised the refusal is not excused by an unserved member the case also called', async () => {
      await expect(checkRustArm(rustCase({
        opts: { methods: [SERVED, REFUSED] as never }, calls: new Set([SERVED, REFUSED]),
        run: async () => { throw refusal(own, SERVED, 'option filter'); },
      }), tally())).rejects.toThrow('declines');
    });
  });

  test('a divergence row passes only when both answers are equal after its normaliser, and they still differ raw', async () => {
    const ours = [{ slug: 'b', score: 0.9 }, { slug: 'a', score: 0.1 }];
    const theirs = [{ slug: 'a', score: 3 }, { slug: 'b', score: 2 }];
    const t = tally();
    await checkRustArm(rustCase({ run: async () => ours, reference: { backend: 'pglite', value: theirs }, divergence: row('ranking-order-and-score') }), t);
    expect(t).toEqual({ compared: 0, refused: 0, diverged: 1 });
  });

  test('FALSE PASS 2: a divergence row no longer excuses a thrown error', async () => {
    const t = tally();
    await expect(checkRustArm(rustCase({
      run: async () => { throw new Error('rust blew up'); },
      reference: { backend: 'pglite', value: [] }, divergence: row('ranking-order-and-score'),
    }), t)).rejects.toThrow('rust blew up');
    expect(t.diverged).toBe(0);
  });

  test('a divergence row does not excuse a different set of rows', async () => {
    await expect(checkRustArm(rustCase({
      run: async () => [{ slug: 'a', score: 1 }], reference: { backend: 'pglite', value: [{ slug: 'a', score: 2 }, { slug: 'b', score: 1 }] },
      divergence: row('ranking-order-and-score'),
    }), tally())).rejects.toThrow();
  });

  test('a stale divergence row (the answers now match) fails', async () => {
    await expect(checkRustArm(rustCase({
      run: async () => [{ slug: 'a', score: 1 }], reference: { backend: 'pglite', value: [{ slug: 'a', score: 1 }] },
      divergence: row('ranking-order-and-score'),
    }), tally())).rejects.toThrow('remove the row');
  });

  test('a divergence row that names no normaliser, or an unknown one, fails', async () => {
    await expect(checkRustArm(rustCase({
      run: async () => 1, reference: { backend: 'pglite', value: 2 }, divergence: row('nope'),
    }), tally())).rejects.toThrow('does not exist');
  });

  test('every row of test/rust-expected-divergence/ names a normaliser that exists', () => {
    for (const r of readDivergences()) expect(Object.keys(DIVERGENCE_NORMALIZERS)).toContain(r.normalizer);
  });
});

describe('a refusal must be attributed to the call that raised it', () => {
  const capabilityOf = (member: string) => rustMemberCapability(member) ?? 'pages';
  const SECOND = 'putPage';

  test('NEGATIVE: a refusal that names a member the case already called, raised by another call, credits neither', async () => {
    const calls = new Set<string>();
    const refusals: unknown[] = [];
    const fake = {
      getPage: async () => 'row',
      putPage: async () => { throw refusal(capabilityOf(SERVED), SERVED); },
    } as never;
    const engine = recordingEngine(fake, calls, refusals);
    const t = tally();
    await expect(checkRustArm(rustCase({
      opts: { methods: [SERVED, SECOND] as never, declines: [{ member: SERVED, option: '(none)' }] }, calls, refusals,
      run: async () => { await engine.getPage('a'); await engine.putPage('a', {} as never); },
    }), t)).rejects.toThrow();
    expect(t.refused).toBe(0);
  });

  test('NEGATIVE: a refusal caught on the way, whose capability no called member has, fails the case that returned', async () => {
    await expect(checkRustArm(rustCase({
      refusals: [refusal('some_other_capability', SERVED)],
      run: async () => 'ok', reference: { backend: 'pglite', value: 'ok' },
    }), tally())).rejects.toThrow();
  });

  // The terminal refusal is raised by a recorded call of an unserved member, so it is accepted on its own (the control
  // passes); the only difference in the negative is a refusal of a served member, caught on the way and not listed.
  const endsOnAcceptedRefusal = (caught: boolean, declines?: { member: string; option: string }[]) => {
    const calls = new Set<string>();
    const refusals: unknown[] = [];
    const engine = recordingEngine({
      getPage: async () => { if (caught) throw refusal(capabilityOf(SERVED), SERVED); return 'row'; },
      executeRaw: async () => { throw refusal(capabilityOf(REFUSED)); },
    } as never, calls, refusals) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    return rustCase({
      opts: { methods: [REFUSED] as never, ...(declines ? { declines } : {}) }, calls, refusals,
      run: async () => { await engine.getPage!('a').catch(() => undefined); return engine.executeRaw!('select 1'); },
    });
  };

  test('control: the same case with no refusal caught on the way passes on its accepted terminal refusal', async () => {
    const t = tally();
    await checkRustArm(endsOnAcceptedRefusal(false), t);
    expect(t).toEqual({ compared: 0, refused: 1, diverged: 0 });
  });

  test('NEGATIVE: a refusal caught on the way that the case does not list fails the case that ends on an accepted refusal', async () => {
    const t = tally();
    await expect(checkRustArm(endsOnAcceptedRefusal(true), t)).rejects.toThrow(/refused: raw_sql \(the case had caught \d+ typed refusal\(s\) before this\)/);
    expect(t.refused).toBe(0);
  });

  test('control: listing that caught refusal under its member and option makes the same case pass', async () => {
    const t = tally();
    await checkRustArm(endsOnAcceptedRefusal(true, [{ member: SERVED, option: '(none)' }]), t);
    expect(t).toEqual({ compared: 0, refused: 1, diverged: 0 });
  });
});

describe('a refusal needs a recorded origin, and every form of refusal is recorded', () => {
  const capability = rustMemberCapability(SERVED)!;
  const envelopeOnly = (member: string) => ({
    message: 'refused', envelope: { code: 'engine_capability_missing', detail: { code: 'engine_capability_missing', reason: capability } },
    detail: `member=${member} capability=${capability} outcome=none written=nothing`,
  });
  const run = (engine: Record<string, unknown>, body: (e: any) => Promise<unknown>, over: Partial<RustCase<unknown>> = {}) => {
    const calls = new Set<string>();
    const refusals: unknown[] = [];
    const recorded = recordingEngine(engine as never, calls, refusals);
    return checkRustArm(rustCase({ calls, refusals, run: () => body(recorded), reference: { backend: 'pglite', value: 'ok' }, ...over }), tally());
  };

  test('NEGATIVE: a refusal the case threw itself, naming a member it called and got an answer from, earns that member nothing', async () => {
    const t = tally();
    const calls = new Set<string>();
    const refusals: unknown[] = [];
    const engine = recordingEngine({ getPage: async () => 'row' } as never, calls, refusals);
    await expect(checkRustArm(rustCase({
      opts: { methods: [SERVED] as never, declines: [{ member: SERVED, option: '(none)' }] }, calls, refusals,
      run: async () => { await engine.getPage('a'); throw refusal(capability, SERVED); },
    }), t)).rejects.toThrow();
    expect(t.refused).toBe(0);
  });

  test('a refusal the case threw itself is listed under the case, and then it passes', async () => {
    const t = tally();
    await checkRustArm(rustCase({
      opts: { methods: [SERVED] as never, declines: [{ member: CASE_RAISED, option: '(none)' }] },
      run: async () => { throw refusal(capability, SERVED); },
    }), t);
    expect(t.refused).toBe(1);
  });

  test('NEGATIVE: a refusal thrown synchronously and caught by the case is recorded, so a returned value does not pass', async () => {
    await expect(run({ getPage: () => { throw refusal(capability, SERVED); } }, async (e) => {
      try { e.getPage('a'); } catch { /* the case carries on */ }
      return 'ok';
    })).rejects.toThrow();
  });

  test('NEGATIVE: a refusal that only carries a structured envelope is recorded, so a returned value does not pass', async () => {
    await expect(run({ getPage: async () => { throw envelopeOnly(SERVED); } }, async (e) => {
      await e.getPage('a').catch(() => undefined);
      return 'ok';
    })).rejects.toThrow();
  });

  // The case declares the member it really calls, so the only obligation left is the caught refusal: the control (the
  // store handle answers) passes and is counted equal, and the negative differs from it only in that refusal.
  const throughStoreHandle = (refuses: boolean) => {
    const store = { nextScanSlug: async () => { if (refuses) throw refusal(capability, 'nextScanSlug'); return 'slug'; } };
    return run({ persistenceUpkeepStore: async () => store }, async (e) => {
      const held = await e.persistenceUpkeepStore();
      await held.nextScanSlug('default', null).catch(() => undefined);
      return 'ok';
    }, { opts: { methods: ['persistenceUpkeepStore'] as never } });
  };

  test('control: a case that calls a store handle the engine returned, and gets an answer, passes', async () => {
    await throughStoreHandle(false);
  });

  test('NEGATIVE: a refusal raised by a store handle the engine returned is recorded, so a returned value does not pass', async () => {
    await expect(throughStoreHandle(true)).rejects.toThrow('caughtRefusals');
  });

  test('a store handle refusal that ends the case and is listed under its own member still passes', async () => {
    const store = { nextScanSlug: async () => { throw refusal('managed_persistence', 'nextScanSlug'); } };
    const t = tally();
    const calls = new Set<string>(['persistenceUpkeepStore']);
    const refusals: unknown[] = [];
    const engine = recordingEngine({ persistenceUpkeepStore: async () => store } as never, calls, refusals) as any;
    await checkRustArm(rustCase({
      opts: { methods: ['persistenceUpkeepStore'] as never, declines: [{ member: 'nextScanSlug', option: '(none)' }] }, calls, refusals,
      run: async () => (await engine.persistenceUpkeepStore()).nextScanSlug('default', null),
    }), t);
    expect(t.refused).toBe(1);
  });
});
