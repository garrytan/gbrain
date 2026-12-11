/**
 * Fixture for the summary-surface cases (ported from a gbrain-evals summary-surface check): a private
 * meeting only alice-example reads, a public meeting, an entity whose first prose line is a hidden citation bullet (the
 * pointer synopsis), and an entity whose second revision adds a hidden citation bullet (the brief narrative).
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';

export const SUMMARY = {
  MEMBER: 'bob-example',
  READER: 'alice-example',
  PRIVATE: 'meetings/smry-private',
  OPEN_PAGE: 'meetings/smry-open',
  POINTER_PAGE: 'people/nina-example',
  BRIEF_PAGE: 'people/nell-example',
  SECRET: 'quillfeather',
  OPEN: 'marigoldvane',
  /** The public line revision 2 adds next to the hidden bullet: the brief's control. */
  ADDED: 'Nell Example joined the board of a-company.',
  POINTER_WINDOW: 'user: what about Nina Example?',
} as const;

const bullets = (withHidden: boolean) => `## Timeline\n\n${withHidden ? `- **2027-07-02** | ${SUMMARY.PRIVATE} — smry H000 discussed the ${SUMMARY.SECRET} plan\n` : ''}- **2027-07-01** | ${SUMMARY.OPEN_PAGE} — smry V000 presented the ${SUMMARY.OPEN} demo\n`;
export const briefPage = (withHidden: boolean) => `---\ntype: person\ntitle: Nell Example\n---\n\nNell Example is an invented person who works on the ${SUMMARY.OPEN} demo.\n${withHidden ? `${SUMMARY.ADDED}\n` : ''}\n${bullets(withHidden)}`;
export const pointerPage = () => `---\ntype: person\ntitle: Nina Example\n---\n\n${bullets(true)}`;

/** The pages; the brief entity gets a second revision that adds the hidden bullet. Members are the caller's to add. */
export async function seedSummarySurfaces(engine: BrainEngine): Promise<void> {
  await importFromContent(engine, SUMMARY.PRIVATE, `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [${SUMMARY.READER}]\n---\nNina Example, Nell Example and alice discussed the ${SUMMARY.SECRET} plan.`, { noEmbed: true } as never);
  await importFromContent(engine, SUMMARY.OPEN_PAGE, `---\ntype: meeting\ntitle: Open Standup\n---\nNina Example and Nell Example presented the ${SUMMARY.OPEN} demo.`, { noEmbed: true } as never);
  await importFromContent(engine, SUMMARY.POINTER_PAGE, pointerPage(), { noEmbed: true } as never);
  await importFromContent(engine, SUMMARY.BRIEF_PAGE, briefPage(false), { noEmbed: true } as never);
  await engine.createVersion(SUMMARY.BRIEF_PAGE, { sourceId: 'default' });
  await importFromContent(engine, SUMMARY.BRIEF_PAGE, briefPage(true), { noEmbed: true } as never);
}
