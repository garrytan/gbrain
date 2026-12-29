/** #14875: an unquoted YAML date or number in `tags:` gives the same tag as the quoted one, in every time zone. */
import { describe, expect, test } from 'bun:test';
import { parseMarkdown, serializeMarkdown } from '../src/core/markdown.ts';
import { withEnv } from './helpers/with-env.ts';

const parse = (tags: string) => parseMarkdown(`---\ntype: note\ntitle: Garden plan\n${tags}\n---\nBasil.\n`, 'notes/garden-plan.md');

const CASES: Array<[name: string, yaml: string, tags: string[]]> = [
  ['block list', 'tags:\n  - 2026-05-01\n  - plants', ['2026-05-01', 'plants']],
  ['flow list', 'tags: [2026-05-01, plants]', ['2026-05-01', 'plants']],
  ['lone date', 'tags: 2026-05-01', ['2026-05-01']],
  ['lone number', 'tags: 2026', ['2026']],
  ['quoted date (control)', 'tags: ["2026-05-01"]', ['2026-05-01']],
  ['numbers and booleans (control)', 'tags: [2026, true]', ['2026', 'true']],
  ['comma string (control)', 'tags: garden, plants', ['garden', 'plants']],
  ['nested items (control)', 'tags: [plants, [a, b], {c: d}]', ['plants']],
  ['empty (control)', 'tags:', []],
];

for (const tz of ['America/Los_Angeles', 'UTC', 'Asia/Kolkata']) {
  describe(`frontmatter tags with TZ=${tz}`, () => {
    for (const [name, yaml, tags] of CASES) {
      test(name, async () => {
        await withEnv({ TZ: tz }, async () => {
          const parsed = parse(yaml);
          expect(parsed.tags).toEqual(tags);
          const again = parseMarkdown(serializeMarkdown(parsed.frontmatter, parsed.compiled_truth, parsed.timeline, parsed), 'notes/garden-plan.md');
          expect(again.tags).toEqual(tags);
        });
      });
    }
  });
}
