import { expect, test } from 'bun:test';
import { applyPageSectionEdit } from '../src/core/persistence/page-edit.ts';
import { scanMarkdownSectionsSync } from '../src/core/markdown-sections.ts';

function addSection(truth: string) {
  const page = {
    slug: 'fieldbook', source_id: 'default', title: 'Fieldbook', type: 'note',
    compiled_truth: truth, timeline: '', frontmatter: {},
  } as Parameters<typeof applyPageSectionEdit>[0];
  return applyPageSectionEdit(page, [], false, {
    mode: 'append', heading: 'Observations', content: 'Blue sky', create_if_missing: true,
  }).after;
}

for (const marker of ['~~~', '```']) {
  test(`section creation refuses inside an unclosed ${marker} code block and succeeds once closed (#12902)`, () => {
    const prefix = `# Trail\n\n${marker}text\nbirch`;
    let refusal: unknown;
    try {
      addSection(prefix);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: 'edit_invalid' });
    const result = addSection(`${prefix}\n${marker}`);
    expect(scanMarkdownSectionsSync(result, { targetHeading: 'Observations' }).matches).toHaveLength(1);
  });
}
