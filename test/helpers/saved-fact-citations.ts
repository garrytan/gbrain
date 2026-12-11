/**
 * Fixture for the saved-fact cases: a private meeting only one reader may read, a public meeting, an entity page, and
 * saved facts (rows of the facts table, world visible) that quote dated citation bullets of those meetings.
 */
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';

export const SF = {
  MEMBER: 'bob-example',
  READER: 'alice-example',
  PRIVATE: 'meetings/sf-private',
  OPEN_PAGE: 'meetings/sf-open',
  ENTITY: 'people/gerda-example',
  SECRET: 'quillfeather',
  OPEN: 'marigoldvane',
  /** The date only the hidden bullets carry. */
  HIDDEN_DATE: '2027-07-02',
  /** A saved fact whose first line is a hidden citation bullet (the facts-arm row prefixes line 0). */
  HIDDEN_FACT: '- **2027-07-02** | meetings/sf-private — sf H000 discussed the quillfeather plan',
  /** A saved fact that quotes only a public bullet. */
  OPEN_FACT: '- **2027-07-01** | meetings/sf-open — sf V000 presented the marigoldvane demo',
  /** An entity fact: a hidden bullet on the first line, then a public line. */
  ENTITY_MIXED: '- **2027-07-02** | meetings/sf-private — sf H001 reviewed the quillfeather budget\nGerda Example tracks the marigoldvane budget.',
  /** A word only the hidden bullet of ORACLE_FACT holds: a search for it must answer as for a word no fact holds. */
  ORACLE: 'zephyrgate',
  /** A fact whose public line matches `ORACLE_PUBLIC_QUERY` and whose hidden bullet holds `ORACLE`. */
  ORACLE_FACT: 'Plain note about the orchard harvest.\n- **2027-07-02** | meetings/sf-private — sf H002 holds the zephyrgate detail',
  ORACLE_PUBLIC_QUERY: 'orchard harvest',
  /** A fact with no entity (so its follow-up is a grep of its text): a hidden bullet on the first line, then a public line. */
  FOLLOW_FACT: '- **2027-07-02** | meetings/sf-private — sf H003 hid the ledger\nGlimmerton Example keeps a public ledger of orchard sales.',
  FOLLOW_QUERY: 'glimmerton ledger',
} as const;

const fact = (text: string, extra: Partial<NewFact> = {}): NewFact =>
  ({ fact: text, entity_slug: null, visibility: 'world', source: 'fixture', embedding: null, ...extra }) as NewFact;

/** The pages and facts. Members are the caller's to add. */
export async function savedFactSeed(engine: BrainEngine): Promise<void> {
  await importFromContent(engine, SF.PRIVATE, `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [${SF.READER}]\n---\nThe board discussed the ${SF.SECRET} plan.`, { noEmbed: true } as never);
  await importFromContent(engine, SF.OPEN_PAGE, `---\ntype: meeting\ntitle: Open Standup\n---\nThe team presented the ${SF.OPEN} demo.`, { noEmbed: true } as never);
  await importFromContent(engine, SF.ENTITY, `---\ntype: person\ntitle: Gerda Example\n---\nGerda Example is an invented person.`, { noEmbed: true } as never);
  await engine.insertFact(fact(SF.HIDDEN_FACT, { valid_from: new Date('2027-07-02T00:00:00Z') }), { source_id: 'default' });
  await engine.insertFact(fact(SF.OPEN_FACT, { valid_from: new Date('2027-07-01T00:00:00Z') }), { source_id: 'default' });
  await engine.insertFact(fact(SF.ORACLE_FACT, { valid_from: new Date('2027-07-04T00:00:00Z') }), { source_id: 'default' });
  await engine.insertFact(fact(SF.FOLLOW_FACT, { valid_from: new Date('2027-07-05T00:00:00Z') }), { source_id: 'default' });
  await engine.insertFact(fact(SF.ENTITY_MIXED, { entity_slug: SF.ENTITY, valid_from: new Date('2027-07-03T00:00:00Z') }), { source_id: 'default' });
}
