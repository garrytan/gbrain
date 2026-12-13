import type { Migration } from './types.ts';
import { ensureFactsFtsIndex } from '../facts/fts-index.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { migrationNotice } from './helpers.ts';

export const v351: Migration = {
  version: 351,
  name: 'facts_keyword_leaf',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: async engine => {
    await ensureFactsFtsIndex(engine, { lang: getFtsLanguage(), version: 351, notice: migrationNotice });
  },
};
