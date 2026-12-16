import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ignoredPrivacyLabels, ignoredPrivacyLabelNotice, ignoredPrivacyLabelRunNotice } from '../src/core/search/ignored-privacy-labels.ts';
import { privacyLabelIgnoredCheck } from '../src/commands/doctor/checks/privacy-label-ignored.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('an alias decides placement for the whole page in import and doctor notices', async () => {
  const mixed = { access: 'private', confidentiality: 'personal' };
  const labels = ignoredPrivacyLabels({ type: 'note', frontmatter: mixed }, { honorAliases: false });
  const single = ignoredPrivacyLabelNotice({
    labels: labels.map(label => ({ ...label, pages: 1 })), pages: 1,
    repo: true, canonicalGit: true, sourceId: 'default', honorAliases: false, run: 'import',
  });
  expect(single.user_message).toContain('readable over MCP');
  expect(single.user_message).not.toContain('pushed to git');

  await engine.setConfig('visibility.honor_aliases', 'false');
  await engine.executeRaw(`UPDATE sources SET config = '{"canonical":"git"}' WHERE id = 'default'`);
  const add = (slug: string, frontmatter: Record<string, string>) => engine.putPage(slug, {
    title: 'Garden', type: 'note', compiled_truth: 'Season plan', frontmatter,
  }, { sourceId: 'default' });
  await add('garden/oak', mixed);
  await add('garden/elm', { confidentiality: 'secret', access: 'personal' });
  const read = (...slugs: string[]) => ignoredPrivacyLabelRunNotice(engine, 'default', { slugs }, 'import');
  const both = await read('garden/oak', 'garden/elm');
  expect(both?.user_message).toContain('readable over MCP');
  expect(both?.user_message).not.toContain('pushed to git');
  const check = await privacyLabelIgnoredCheck(engine);
  expect(check.status).toBe('warn');
  expect(check.message).not.toContain('unrecognized values do not keep them out of git');

  await add('garden/fir', { access: 'personal' });
  expect((await read('garden/oak', 'garden/fir'))?.user_message).toContain('pushed to git');
  expect((await privacyLabelIgnoredCheck(engine)).message).toContain('unrecognized values do not keep them out of git');
});
