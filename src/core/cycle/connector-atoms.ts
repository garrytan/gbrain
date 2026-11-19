/**
 * #5856: atom extraction of connector `email` and `meeting` pages is on by
 * default and bounded by the per-attempt auto-drain budget. Setting
 * `cycle.extract_atoms.connector_pages` to false (or 0/off/no) opts out: atom
 * discovery and the backlog count then skip those pages of Google and GitHub
 * connector sources, so no routine cycle, drain or autopilot auto-drain sends
 * their bodies to the chat model. Other page types of a connector source, and
 * every page of a checkout-backed source, are unaffected.
 *
 * `cycle.extract_atoms.skip_bulk_email` (default off) narrows instead of
 * opting out: with it on, discovery and the backlog count also skip a
 * connector `email` page whose Gmail labels carry a bulk category
 * (BULK_CATEGORY_LABELS, the open-loop rule) unless the account owner wrote
 * in the thread (a `SENT` label, or the page's `account` among `senders`).
 */
import type { BrainEngine } from '../engine.ts';
import { CONNECTOR_SOURCE_KINDS } from '../persistence/connector-identity.ts';
import { BULK_CATEGORY_LABELS } from '../google/gmail-categories.ts';

export const CONNECTOR_ATOM_PAGES_KEY = 'cycle.extract_atoms.connector_pages';
export const CONNECTOR_ATOM_SKIP_BULK_EMAIL_KEY = 'cycle.extract_atoms.skip_bulk_email';
export const CONNECTOR_ATOM_PAGE_TYPES = ['email', 'meeting'] as const;

const configValue = async (engine: BrainEngine, key: string) =>
  ((await engine.getConfig(key).catch(() => null)) ?? '').trim();

export async function connectorAtomPagesEnabled(engine: BrainEngine): Promise<boolean> {
  return !/^(false|0|off|no)$/i.test(await configValue(engine, CONNECTOR_ATOM_PAGES_KEY));
}

export async function connectorAtomSkipBulkEmail(engine: BrainEngine): Promise<boolean> {
  return /^(true|1|on|yes)$/i.test(await configValue(engine, CONNECTOR_ATOM_SKIP_BULK_EMAIL_KEY));
}

/** The discovery/backlog predicate over `pages p`: empty by default; the connector email/meeting exclusion when opted out; else the bulk-email exclusion when that is on. */
export async function connectorAtomExclusionSql(engine: BrainEngine): Promise<string> {
  const list = (values: readonly string[]) => values.map(v => `'${v}'`).join(',');
  const connectorSource = `EXISTS (SELECT 1 FROM sources cs
        WHERE cs.id = p.source_id AND cs.config->>'kind' IN (${list(CONNECTOR_SOURCE_KINDS)}))`;
  if (!(await connectorAtomPagesEnabled(engine))) {
    return `AND NOT (p.type IN (${list(CONNECTOR_ATOM_PAGE_TYPES)}) AND ${connectorSource})`;
  }
  if (!(await connectorAtomSkipBulkEmail(engine))) return '';
  // COALESCE: a page without `labels` must stay in, not drop out on a NULL predicate.
  return `AND NOT COALESCE(p.type = 'email' AND ${connectorSource}
        AND jsonb_typeof(p.frontmatter->'labels') = 'array'
        AND p.frontmatter->'labels' ?| ARRAY[${list(BULK_CATEGORY_LABELS)}]
        AND NOT p.frontmatter->'labels' ? 'SENT'
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.frontmatter->'senders') = 'array'
                                                                    THEN p.frontmatter->'senders' ELSE '[]'::jsonb END) AS s(addr)
          WHERE lower(s.addr) = lower(p.frontmatter->>'account')), false)`;
}
