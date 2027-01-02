/**
 * A collector's source when a brain moves to the opt-in rust-next engine and back. The old brain has its account in the source's row, how far it has read in
 * `op_checkpoints`, and what it wrote in each page's versions; this one has that in three files beside the brain (`collector-settings.ts`). Without them
 * the account would get a second source, where everything is read again, what was purged as well.
 */
import { ensureOwnerOnlyMarkTriggersAtRun } from '../access/owner-only-marks.ts';
import { writeRows } from '../brain-copy/bring-close.ts';
import { COLLECTOR_KIND, parseCollectorSourceConfig } from '../connectors/collector-config.ts';
import { isByConnector } from '../connectors/collector-page.ts';
import { connectorDbCursorKey, writeConnectorDbCursor } from '../connectors/db-cursor.ts';
import { storedConnectorPage } from '../connectors/fence-carry.ts';
import { managedBrain, readConnectorCursorState } from '../connectors/item-holds-store.ts';
import { connectorTextSql, pagesNamingItem } from '../connectors/owner-labels.ts';
import { collectorPagesWithoutHeader, readState, writeState } from '../connectors/saving-brain.ts';
import type { CollectorSettings } from '../connectors/saving.ts';
import type { BrainEngine } from '../engine.ts';
import { asRendered, lastRender, markRendered, renderedParts } from '../google/own-text.ts';
import { connectorCheckpointKey, connectorIdentity } from '../persistence/connector-identity.ts';
import { CONNECTOR_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { parseSourceConfig } from '../sources-load.ts';
import type { Page } from '../types.ts';
import {
  collectorFile, collectorIds, collectorState, madeOf, openCollectorItems, writeCollectorFile, writeCollectorState, type CollectorItem, type Made,
} from './collector-settings.ts';
import { purgedItem } from './google-settings.ts';

const AT_ONCE = 500;
type Rendered = Parameters<typeof renderedParts>[0];
interface SourceRow { id: string; name: string | null; incarnation: string; archived: boolean; local_path: string | null; config: Record<string, unknown> }

const headerOf = (stored: unknown) => (typeof stored === 'string' ? JSON.parse(stored) : stored ?? {}) as Record<string, unknown>;
const sourcesIn = async (engine: BrainEngine): Promise<SourceRow[]> =>
  (await engine.executeRaw<SourceRow>('SELECT id, name, incarnation::text AS incarnation, archived, local_path, config FROM sources ORDER BY id')).map(row => ({ ...row, config: parseSourceConfig(row.config) }));

/** `isAgain`: the brain had moved before, and somebody may have saved on the Rust engine since. Then only what is missing there is written. */
export async function takeCollectors(engine: BrainEngine, dir: string, isAgain: boolean): Promise<void> {
  for (const source of (await sourcesIn(engine)).filter(({ config }) => config.kind === COLLECTOR_KIND)) {
    const { id, name, config } = source;
    if (isAgain && collectorFile(dir, id)) continue;
    const { service, accountId } = parseCollectorSourceConfig(config);
    const { aside, last_run, last_good_at, older_items } = await readState(engine, source);
    const { positions = {} } = (await readConnectorCursorState(engine, source) ?? {}) as { positions?: Record<string, string> };
    writeCollectorState(dir, id, { positions, aside: aside.map(({ requestId: _, ...item }) => item), last_run, last_good_at, older_items });
    openCollectorItems(dir, id).fill(await itemsIn(engine, id));
    // The last one: with it the source is there.
    writeCollectorFile(dir, id, { account: { service, id: accountId, ...(typeof config.account_label === 'string' ? { label: config.account_label } : {}) },
      settings: (config.settings ?? {}) as CollectorSettings, ...(name && name !== id ? { name } : {}) });
  }
}

/** Each item's page, the live one rather than a deleted one, with the hashes of what the collector last wrote there. */
async function itemsIn(engine: BrainEngine, source: string): Promise<CollectorItem[]> {
  // Of an item's pages the last one counts.
  const pages = [...(await collectorPagesWithoutHeader(engine, source)).reverse(), ...(await pagesNamingItem(engine, source, 'collector_item')).filter(page => page.own)].sort((a, b) => Number(a.live) - Number(b.live));
  const made = new Map<string, Made>(), slugs = [...new Set(pages.map(page => page.slug))];
  for (let at = 0; at < slugs.length; at += AT_ONCE) {
    const rows = await engine.executeRaw<Rendered & { slug: string; is_whole: boolean }>(`SELECT slug, title, frontmatter, is_whole, CASE WHEN is_whole THEN compiled_truth END AS compiled_truth FROM (
      SELECT *, ${connectorTextSql('pages')} AND body_storage IS DISTINCT FROM 'segmented' AS is_whole FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])) pages`, [source, slugs.slice(at, at + AT_ONCE)]);
    for (const { slug, is_whole, ...row } of rows) {
      const page = is_whole ? { ...row, frontmatter: headerOf(row.frontmatter) } : await storedConnectorPage(engine, source, slug, 'engine move', true);
      // Where no version tells, the text may be somebody's.
      const last = is_whole || !page ? 'page' : await lastRender(engine, page as Page, COLLECTOR_KIND);
      if (page && last) made.set(slug, madeOf(renderedParts(asRendered(page, last))));
    }
  }
  return pages.map(({ slug, item, frontmatter }) => ({ item, slug, ...(typeof frontmatter?.collector_part === 'string' ? { part: frontmatter.collector_part } : {}), made: made.has(slug) ? [made.get(slug)!] : [] }));
}

/** Which of these were purged on the Rust engine or before. */
type Purged = (source: string, hashes: string[]) => Promise<boolean[]>;

/** What a run in the old brain has to know of the pages that came back: which text is the collector's, or else it would count as somebody's notes, and which items were purged. */
export async function tellCollectors(engine: BrainEngine, dir: string, arePurged: Purged): Promise<void> {
  const here = new Set((await sourcesIn(engine)).map(({ id }) => id));
  for (const source of collectorIds(dir).filter(id => here.has(id))) {
    const items = [...openCollectorItems(dir, source).all.values()];
    await tellWhatItWrote(engine, source, items);
    for (let at = 0; at < items.length; at += AT_ONCE) {
      const some = items.slice(at, at + AT_ONCE).map(({ item, slug }) => ({ slug, mark: purgedItem('collector_item', item, slug)[0]! })), are = await arePurged(source, some.map(({ mark }) => mark)), purged = some.filter((_, i) => are[i]);
      if (purged.length) await writeRows(engine, async tx => {
        for (const { slug, mark } of purged) await tx.executeRaw('INSERT INTO page_purges (source_id, content_hash, slug, request_id) VALUES ($1, $2, $3, gen_random_uuid()) ON CONFLICT DO NOTHING', [source, mark, slug]);
      });
    }
  }
}

async function tellWhatItWrote(engine: BrainEngine, source: string, items: readonly CollectorItem[]): Promise<void> {
  const byItem = new Map(items.map(item => [item.item, item])), bySlug = new Map(items.map(item => [item.slug, item]));
  const isMade = (page: Rendered, made: readonly Made[]) => {
    const { text, fields } = madeOf(renderedParts(page)), same = made.filter(one => one.text === text), known = new Set(same.flatMap(one => one.fields));
    return same.length > 0 && fields.every(field => known.has(field));
  };
  const pages = await engine.executeRaw<{ id: number; slug: string }>(`SELECT id, slug FROM pages WHERE source_id = $1 AND NOT ${connectorTextSql('pages')} ORDER BY id`, [source]);
  for (const { id, slug } of pages) {
    const page = await storedConnectorPage(engine, source, slug, 'engine back', true);
    if (!page || Number(page.id) !== Number(id)) continue;
    const named = page.frontmatter?.collector_item, its = typeof named === 'string' ? byItem.get(named) : bySlug.get(slug);
    if (!its || slug !== its.slug && !isByConnector(page.frontmatter)) continue;
    const versions = (await engine.executeRaw<Omit<Rendered, 'frontmatter'> & { id: number; frontmatter: unknown }>(`SELECT id, title, frontmatter, compiled_truth FROM page_versions
      WHERE page_id = $1 AND COALESCE(write_origin->>'channel', '') NOT LIKE '${CONNECTOR_AUTHOR_PREFIX}%' AND compiled_truth IS NOT NULL ORDER BY id`, [id])).map(version => ({ ...version, frontmatter: headerOf(version.frontmatter) }));
    const [first] = await engine.executeRaw<{ id: number }>("SELECT id FROM page_versions WHERE page_id = $1 AND frontmatter->>'collector_item' = $2 ORDER BY id LIMIT 1", [id, its.item]);
    // The oldest one that names the item says who made the page.
    const ours = versions.filter(version => version.id === first?.id && isByConnector(version.frontmatter) || isMade(version, its.made)).map(version => version.id), isPage = isMade(page, its.made);
    if (ours.length || isPage) await writeRows(engine, async tx => {
      if (ours.length) await tx.executeRaw(`UPDATE page_versions SET write_origin = jsonb_build_object('channel', $2::text) WHERE id = ANY($1::int[])`, [ours, `${CONNECTOR_AUTHOR_PREFIX}${COLLECTOR_KIND}`]);
      if (isPage) await markRendered(tx, COLLECTOR_KIND, source, slug);
    });
  }
}

/** Whose each source is, what its owner chose and how far it has read, also of one that was added on the Rust engine. */
export async function returnCollectors(engine: BrainEngine, dir: string): Promise<void> {
  const isManaged = await managedBrain(engine), there = new Set(collectorIds(dir));
  for (const source of (await sourcesIn(engine)).filter(({ id, config }) => there.has(id) && (config.kind === undefined || config.kind === COLLECTOR_KIND))) {
    const { id, incarnation, config: was } = source, { account, settings } = collectorFile(dir, id)!, { positions, aside, last_run, last_good_at, older_items } = collectorState(dir, id);
    // One that is new here was made for its owner alone, unless he opened it there.
    const isClosed = was.kind === undefined && was.federated !== true;
    const config = { ...was, kind: COLLECTOR_KIND, service: account.service, account_id: account.id, ...(account.label ? { account_label: account.label } : {}), settings, ...(isClosed ? { owner_only: true } : {}) };
    const identity = connectorIdentity(COLLECTOR_KIND, config, source.local_path), state = { positions };
    await writeRows(engine, async tx => {
      await tx.updateSourceConfig(id, config);
      await writeState(tx, { version: 1, source_id: id, incarnation, aside, last_run, last_good_at, older_items });
      if (!isManaged) { await writeConnectorDbCursor(tx, connectorDbCursorKey(id, incarnation, identity), state); return; }
      await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('managed-connector', $1, jsonb_build_array(jsonb_build_object('generation', 1, 'state', $2::text::jsonb)))
        ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = jsonb_build_array(jsonb_build_object('generation', COALESCE((op_checkpoints.completed_keys->0->>'generation')::int, 0) + 1, 'state', $2::text::jsonb)), updated_at = now()`,
      [connectorCheckpointKey(id, incarnation, identity), JSON.stringify(state)]);
    });
    if (isClosed) await ensureOwnerOnlyMarkTriggersAtRun(engine, true);
  }
}
