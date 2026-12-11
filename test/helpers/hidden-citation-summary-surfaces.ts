/**
 * Fixture for the Vega night 23 summary-surface cases (ported from gbrain-evals c12s2_summary_surfaces_n23): a private
 * meeting only alice-example reads, a public meeting, an entity whose first prose line is a hidden citation bullet (the
 * pointer synopsis), and an entity whose second revision adds a hidden citation bullet (the brief narrative).
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';

export const N23 = {
  MEMBER: 'bob-example',
  READER: 'alice-example',
  PRIVATE: 'meetings/n23s-private',
  OPEN_PAGE: 'meetings/n23s-open',
  POINTER_PAGE: 'people/nina-example',
  BRIEF_PAGE: 'people/nell-example',
  SECRET: 'quillfeather',
  OPEN: 'marigoldvane',
  /** The public line revision 2 adds next to the hidden bullet: the brief's control. */
  ADDED: 'Nell Example joined the board of a-company.',
  POINTER_WINDOW: 'user: what about Nina Example?',
} as const;

const bullets = (withHidden: boolean) => `## Timeline\n\n${withHidden ? `- **2027-07-02** | ${N23.PRIVATE} — n23s H000 discussed the ${N23.SECRET} plan\n` : ''}- **2027-07-01** | ${N23.OPEN_PAGE} — n23s V000 presented the ${N23.OPEN} demo\n`;
export const briefPage = (withHidden: boolean) => `---\ntype: person\ntitle: Nell Example\n---\n\nNell Example is an invented person who works on the ${N23.OPEN} demo.\n${withHidden ? `${N23.ADDED}\n` : ''}\n${bullets(withHidden)}`;
export const pointerPage = () => `---\ntype: person\ntitle: Nina Example\n---\n\n${bullets(true)}`;

/** The pages; the brief entity gets a second revision that adds the hidden bullet. Members are the caller's to add. */
export async function n23Seed(engine: BrainEngine): Promise<void> {
  await importFromContent(engine, N23.PRIVATE, `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [${N23.READER}]\n---\nNina Example, Nell Example and alice discussed the ${N23.SECRET} plan.`, { noEmbed: true } as never);
  await importFromContent(engine, N23.OPEN_PAGE, `---\ntype: meeting\ntitle: Open Standup\n---\nNina Example and Nell Example presented the ${N23.OPEN} demo.`, { noEmbed: true } as never);
  await importFromContent(engine, N23.POINTER_PAGE, pointerPage(), { noEmbed: true } as never);
  await importFromContent(engine, N23.BRIEF_PAGE, briefPage(false), { noEmbed: true } as never);
  await engine.createVersion(N23.BRIEF_PAGE, { sourceId: 'default' });
  await importFromContent(engine, N23.BRIEF_PAGE, briefPage(true), { noEmbed: true } as never);
}
