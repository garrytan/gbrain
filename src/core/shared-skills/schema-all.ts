import { SHARED_SKILLS_SCHEMA_STATEMENTS, SHARED_SKILLS_DELIVERY_LEASE_SCHEMA_STATEMENTS } from './schema.ts';
import { SHARED_SKILLS_MEMBERSHIP_SCHEMA_STATEMENTS } from './membership-schema.ts';
import { SHARED_SKILLS_PERSISTENCE_SCHEMA_STATEMENTS, SHARED_SKILLS_PUBLICATION_GUARD_STATEMENTS } from './persistence-schema.ts';
import { SHARED_SKILLS_ACCESS_SCHEMA_SQL } from './access-schema.ts';

import { REQUEST_PROTOCOL_GUARD_V287_SQL, REQUEST_PROTOCOL_GUARD_V355_SQL } from './persistence-schema.ts';

const sharedSkillsSchema = (terminalHistory: boolean): string => [
  ...SHARED_SKILLS_SCHEMA_STATEMENTS,
  ...SHARED_SKILLS_MEMBERSHIP_SCHEMA_STATEMENTS,
  ...SHARED_SKILLS_PERSISTENCE_SCHEMA_STATEMENTS.map(sql => terminalHistory && sql === REQUEST_PROTOCOL_GUARD_V287_SQL ? REQUEST_PROTOCOL_GUARD_V355_SQL : sql),
  ...SHARED_SKILLS_PUBLICATION_GUARD_STATEMENTS,
  ...SHARED_SKILLS_DELIVERY_LEASE_SCHEMA_STATEMENTS,
].join(';\n') + ';\n' + SHARED_SKILLS_ACCESS_SCHEMA_SQL;

/** Keeps published migrations byte-identical; fresh schema uses the current guard. */
export const SHARED_SKILLS_SCHEMA_SQL = sharedSkillsSchema(false);
export const SHARED_SKILLS_CURRENT_SCHEMA_SQL = sharedSkillsSchema(true);
