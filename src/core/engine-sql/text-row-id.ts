/**
 * The row a text names, for a join through the primary key: `p.id = ${rowIdOfText('o.fingerprint')}`. Checkpoints and
 * marks keep a row's id as text, and `p.id::text = o.fingerprint` finds it only by reading the whole table. NULL for a
 * text that is not an id as PostgreSQL writes it, so it names exactly the row the text comparison named.
 */
export const rowIdOfText = (text: string): string => `(CASE WHEN ${text} ~ '^[1-9][0-9]{0,17}$' THEN (${text})::bigint END)`;
