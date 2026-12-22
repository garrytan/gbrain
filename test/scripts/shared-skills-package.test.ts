import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

const { fixture } = require('../../scripts/shared-skills-package/proof.mjs');
const { dataBlock } = require('../../scripts/shared-skills-package/reader.mjs');

test('a fixed marker pins the exact original file, not the server representation', () => {
  const marker = '0'.repeat(32);
  const a = fixture('project-a', marker);
  const b = fixture('project-b', marker);
  expect(a.path).toBe('skills/invoice-exception/SKILL.md');
  expect(a.path).toBe(b.path);
  expect(a.content).not.toBe(b.content);
  expect(a.triggers).toEqual(['invoice exception', 'duplicate freight charges']);
  expect(Buffer.byteLength(a.content)).toBe(341);
  expect(a.size).toBe(341);
  const digest = '13747da9da9ea72d980496e48cefff4d6aabaafa60660256cebe4a1d822672f1';
  expect(createHash('sha256').update(a.content).digest('hex')).toBe(digest);
  expect(a.sha256).toBe(digest);
});

test('only the original JSON result survives a mirrored grant notice', () => {
  const data = { type: 'text', text: '{"schema_version":2,"skills":[]}' };
  const notice = {
    code: 'grant_blocked_operations', kind: 'info', contract_version: 1, why: 'Fixture scope',
    fix: { command: 'example only', next: 'tell_user_to_run' },
  };
  const block = { type: 'text', text: '[gbrain notice grant_blocked_operations kind=info]\nwhy: Fixture scope\nfix: example only\nnext: tell_user_to_run' };
  const reply = { content: [data, block], _meta: { gbrain_notices: [notice] } };
  expect(dataBlock({ content: [data] })).toEqual({ schema_version: 2, skills: [] });
  expect(dataBlock(reply)).toEqual({ schema_version: 2, skills: [] });
  for (const invalid of [
    { content: [data, block] },
    { ...reply, content: [data] },
    { ...reply, content: [data, { ...block, text: block.text + '!' }] },
    { ...reply, _meta: { gbrain_notices: [{ ...notice, why: 'Different' }] } },
    { ...reply, content: [data, data, block] },
    { ...reply, structuredContent: { skills: ['other'] } },
    { ...reply, _meta: { ...reply._meta, degraded: true } },
    { ...reply, isError: true },
    ...[{ code: 'something_else', kind: 'info' }, { code: notice.code, kind: 'degraded' }].map(change => ({
      content: [data, { ...block, text: block.text.replace('grant_blocked_operations kind=info', `${change.code} kind=${change.kind}`) }],
      _meta: { gbrain_notices: [{ ...notice, ...change }] },
    })),
  ]) expect(() => dataBlock(invalid)).toThrow();
});
