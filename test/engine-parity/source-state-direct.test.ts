/**
 * Contract: readSourceState answers the same on every engine. It is the source read `gbrain init --rust` needs for its
 * database-only content setup (shared-skills/setup-source-policy.ts): a source's incarnation, archived flag, local path
 * and config as an object; an archived source still reads (with archived true); an unknown id reads null; the `share`
 * lock option changes nothing in the answer.
 */
import { expect } from 'bun:test';
import { sharedSkillSourcePolicy } from '../../src/core/shared-skills/setup-source-policy.ts';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest(
  'a source reads its incarnation, archived flag, local path and config; an unknown id reads null',
  { methods: ['readSourceState'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', { canonical: 'git', nested: { a: 1 } }, '/srv/acme-example');
    await createSource(engine, backend, 'acme2', {});
    await createSource(engine, backend, 'acme-archived', { kind: 'slack' });
    await archiveSource(engine, backend, 'acme-archived');
    const shape = async (id: string, share = false) => {
      const row = await engine.readSourceState(id, share ? { lock: 'share' } : undefined);
      return row && { ...row, incarnation: typeof row.incarnation === 'string' && row.incarnation.length === 36 };
    };
    const result = {
      acme: await shape('acme-example'), acmeShare: await shape('acme-example', true),
      acme2: await shape('acme2'), archived: await shape('acme-archived'), missing: await shape('nobody-example'),
    };
    expect(result).toEqual({
      acme: { incarnation: true, archived: false, local_path: '/srv/acme-example', config: { canonical: 'git', nested: { a: 1 } } },
      acmeShare: { incarnation: true, archived: false, local_path: '/srv/acme-example', config: { canonical: 'git', nested: { a: 1 } } },
      acme2: { incarnation: true, archived: false, local_path: null, config: {} },
      archived: { incarnation: true, archived: true, local_path: null, config: { kind: 'slack' } },
      missing: null,
    });
    return result;
  },
);

parityTest(
  'the shared-skill source policy reads the same source state on every engine',
  { methods: ['readSourceState'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', {});
    await createSource(engine, backend, 'acme-connector', { kind: 'slack' });
    await createSource(engine, backend, 'acme-optout', { shared_skills: false });
    await createSource(engine, backend, 'acme-archived', {});
    await archiveSource(engine, backend, 'acme-archived');
    const policy = async (id: string) => {
      try { return await sharedSkillSourcePolicy(engine, id); } catch (error) { return { error: (error as { code?: string }).code }; }
    };
    const result = {
      plain: await policy('acme-example'), connector: (await policy('acme-connector') as { mode?: string }).mode,
      optout: (await policy('acme-optout') as { mode?: string }).mode, archived: await policy('acme-archived'), missing: await policy('nobody-example'),
    };
    expect(result).toEqual({ plain: { mode: 'content' }, connector: 'preserve_files', optout: 'preserve_files', archived: { error: 'source_changed' }, missing: { error: 'source_changed' } });
    return result;
  },
);
