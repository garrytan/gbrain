import type { Migration } from './types.ts';
import { ensureFactsFtsIndex } from '../facts/fts-index.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { migrationNotice } from './helpers.ts';

export const v352: Migration = {
  version: 352,
  name: 'facts_keyword_leaf',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: async engine => {
    await ensureFactsFtsIndex(engine, { lang: getFtsLanguage(), version: 352, notice: migrationNotice });
  },
};
