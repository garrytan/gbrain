/**
 * Features gbrain removes on or after REMOVAL_DATE because the user's agent does the job: SkillOpt, and guessing which
 * people and companies in a text deserve a page (`extract_entities`). Announced here and in deprecations.d.
 *
 * Every way into one of them emits the `feature_going_away` coaching notice once per use (MCP: at most once a session)
 * and otherwise runs as before.
 */
import type { Notice } from './agent-output.ts';

export const REMOVAL_DATE = '2027-01-12';

const TEXT = {
  skillopt: `SkillOpt (gbrain skillopt, run_skillopt and the nightly skillopt step) goes away on or after ${REMOVAL_DATE}; it still works until then. `
    + 'Your skill files stay as they are. Instead, let your agent try the skill on real tasks, change a copy, and keep the change only if it helps: docs/guides/skill-development.md#improve-a-skill-with-your-agent',
  extract_entities: `extract_entities (gbrain extract-entities) goes away on or after ${REMOVAL_DATE}; it still works until then. `
    + 'Pages it made stay. Instead, read the text, look each name up with find_pages, and write a page with put_page only for someone the text says something real about: docs/guides/entity-detection.md#deciding-who-gets-a-page',
} as const;

export function removalNotice(feature: keyof typeof TEXT): Notice {
  return { code: 'feature_going_away', kind: 'coaching', why: TEXT[feature] };
}

/** For the entries without an op context: the CLI command, the background job and the nightly step. */
export function noteRemoval(feature: keyof typeof TEXT): void {
  process.stderr.write(`[gbrain notice feature_going_away] ${TEXT[feature]}\n`);
}
