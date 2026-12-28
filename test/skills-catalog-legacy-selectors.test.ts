import { expect, spyOn, test } from 'bun:test';
import { skillsCatalogOperations } from '../src/core/ops/skills-catalog.ts';
import * as legacy from '../src/core/shared-skills/compatibility.ts';

test('legacy skill requests reject schema version 2 selectors (#12904)', async () => {
  const active = spyOn(legacy, 'sharedCatalogActive').mockResolvedValue(true);
  const list = spyOn(legacy, 'listLegacySharedSkills').mockResolvedValue({} as never);
  const get = spyOn(legacy, 'getLegacySharedSkill').mockResolvedValue({} as never);
  const call = (name: string, params: Record<string, unknown>) =>
    skillsCatalogOperations.find(operation => operation.name === name)!.handler({} as never, params);

  try {
    await call('list_skills', {});
    await call('get_skill', { name: 'planting', source_id: 'garden' });

    const responses: string[] = [];
    for (const schema_version of [undefined, 1]) {
      for (const key of ['cursor', 'source_id']) {
        responses.push(await call('list_skills', { schema_version, [key]: 'sprout' })
          .then(() => 'accepted', (error: any) => error.code));
      }
      for (const key of ['revision', 'qualified_id', 'pack_id', 'source_incarnation']) {
        responses.push(await call('get_skill', { schema_version, name: 'planting', [key]: 'sprout' })
          .then(() => 'accepted', (error: any) => error.code));
      }
    }

    expect({ responses, listCalls: list.mock.calls.length, getCalls: get.mock.calls.length })
      .toEqual({ responses: Array(12).fill('invalid_params'), listCalls: 1, getCalls: 1 });
  } finally {
    get.mockRestore();
    list.mockRestore();
    active.mockRestore();
  }
});
