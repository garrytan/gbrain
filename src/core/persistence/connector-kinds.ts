/**
 * The connector source kinds (`sources.config.kind`), with no imports so schema
 * migrations and SQL builders can use them without loading a connector. Every
 * kind list and kind branch reads these: a literal kind list elsewhere fails
 * test/connector-kind-routing.test.ts.
 */
export type ConnectorKind = 'google' | 'github' | 'meetings' | 'slack' | 'imessage' | 'apple-contacts' | 'published-works' | 'collector';

export const CONNECTOR_SOURCE_KINDS: readonly ConnectorKind[] = ['google', 'github', 'meetings', 'slack', 'imessage', 'apple-contacts', 'published-works', 'collector'];
/** A connector source kind (`sources.config.kind`). */
export function isConnectorSourceKind(kind: unknown): kind is ConnectorKind { return CONNECTOR_SOURCE_KINDS.includes(kind as ConnectorKind); }
/** The `sources.config` key holding a connector source's directory. */
export function connectorDirKey(kind: ConnectorKind): string {
  switch (kind) {
    case 'google': return 'g_dir';
    case 'github': return 'gh_dir';
    case 'meetings': return 'm_dir';
    case 'slack': return 's_dir';
    case 'imessage': return 'i_dir';
    case 'apple-contacts': return 'ac_dir';
    case 'published-works': return 'pw_dir';
    case 'collector': return 'c_dir';
    default: { const unhandled: never = kind; throw new Error(`Unhandled connector kind: ${String(unhandled)}`); }
  }
}
/**
 * The frontmatter a connector of this kind stamps on each page it writes for an item: a page that has every key of one
 * set is the connector's. A page in the connector's folder without them is the user's own.
 */
export function connectorItemKeys(kind: ConnectorKind): ReadonlyArray<readonly string[]> {
  switch (kind) {
    case 'google': return [['thread_id'], ['event_id'], ['google_contact_id']];
    case 'github': return [['kind', 'repo', 'number'], ['kind', 'repo', 'default_branch']];
    case 'meetings': return [['meeting_id']];
    case 'slack': return [['slack_channel_id']];
    case 'imessage': return [['imessage_chat']];
    case 'apple-contacts': return [['apple_contact_id']];
    case 'published-works': return [['work_key']];
    case 'collector': return [['collector_item']];
    default: { const unhandled: never = kind; throw new Error(`Unhandled connector kind: ${String(unhandled)}`); }
  }
}
/** Whether page `page` of source `source` (table aliases) is one a connector writes, as SQL. */
export function connectorPageSql(page: string, source: string): string {
  return `(CASE ${source}.config->>'kind' ${CONNECTOR_SOURCE_KINDS.map(kind => `WHEN '${kind}' THEN ${
    connectorItemKeys(kind).map(keys => keys.map(key => `${page}.frontmatter->>'${key}' IS NOT NULL`).join(' AND ')).join(' OR ')}`).join(' ')} ELSE false END)`;
}
/** Exhaustive check: kinds whose unmanaged cursor lives in op_checkpoints (db-cursor.ts), never in a state file. */
export function connectorUsesDbCursor(kind: ConnectorKind): boolean {
  switch (kind) {
    case 'google':
    case 'github':
      return false;
    case 'meetings':
    case 'slack':
    case 'imessage':
    case 'apple-contacts':
    case 'published-works':
    case 'collector':
      return true;
    default: { const unhandled: never = kind; throw new Error(`Unhandled connector kind: ${String(unhandled)}`); }
  }
}
/** The connector kinds as a quoted SQL list (`'google','github','meetings','slack','imessage','apple-contacts'`): every SQL filter on connector kinds interpolates it. */
export const CONNECTOR_KINDS_SQL = CONNECTOR_SOURCE_KINDS.map(kind => `'${kind}'`).join(',');
/** The same list in parentheses (`('google',...)`), for engine-sql statements, which splice it as one constant after `IN`. */
export const CONNECTOR_KIND_LIST_SQL = `(${CONNECTOR_KINDS_SQL})`;
