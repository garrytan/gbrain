s=open('test/engine-parity/edge-inputs.test.ts',encoding='utf-8').read()
old="const { parityTest } = parityArms(testBackends());"
new='''const { parityTest: _unused, arms, resetArm } = parityArms(testBackends());
function parityTest(name: string, _opts: unknown, scenario: (engine: any, backend: string, ctx: any) => Promise<unknown>): void {
  test(name, async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      let out: string;
      try {
        out = JSON.stringify(await scenario(arm.engine, arm.backend, { unconnectedEngine: () => { throw new Error('n/a'); } }), (_k, v) => (v === undefined ? '__undefined__' : typeof v === 'number' && !Number.isFinite(v) ? `__${v}__` : Object.is(v, -0) ? '__-0__' : v));
      } catch (e) {
        out = 'THROWN ' + (e as Error).message;
      }
      console.log(`DBG\\t${name}\\t${arm.backend}\\t${out}`);
    }
  }, 120000);
}'''
assert old in s
s=s.replace(old,new).replace("import { describe, expect } from 'bun:test';","import { describe, expect, test } from 'bun:test';")
open('test/engine-parity/zz-edge-debug.test.ts','w',encoding='utf-8').write(s)
