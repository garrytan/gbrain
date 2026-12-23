import type { Migration } from './types.ts';
import { PAGE_PURGE_ITEMS_STATEMENTS } from '../facts/purge-schema.ts';
import { failClosedLedgerGuards } from '../guard-ledger-checks.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// A purged page was recognised by its content hash alone, so a contact, mail thread, meeting, chat day or any other
// connector page came back as soon as one character of it changed. page_purges now also keeps the hashed ids of the item
// (gbrain_page_item_keys), filled by a trigger while the page is still there, and the pages guard refuses the item under
// any name and with any content. A purge recorded before this keeps what its page name says about the item: the name, and
// the id's hash at the end of it. The guard function alone is replaced (re-creating its trigger would lock pages); a
// guard another role owns is left and named, and a later migration run of its owner re-creates it. No page is touched.
export const v361: Migration = {
  version: 361,
  name: 'page_purge_items',
  idempotent: true,
  sql: PAGE_PURGE_ITEMS_STATEMENTS.join(';\n'),
  handler: async engine => {
    const { left, role } = await failClosedLedgerGuards(engine);
    if (left.length === 0) return;
    process.stderr.write(`  guards: ${left.length} purge or withdrawal guard(s) keep their earlier body, so a purged contact, thread or chat day can come back once it changes (${left.join(', ')}): `
      + `CREATE OR REPLACE FUNCTION needs the owner. As that role run ALTER FUNCTION public.<name>() OWNER TO ${role}, or connect gbrain as it; the next migration run re-creates them (docs/ENGINES.md#purge-and-withdrawal-guards).\n`);
  },
};
