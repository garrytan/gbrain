import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { getFtsLanguage, resetFtsLanguageCache } from '../src/core/fts-language.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { searchKeyword as rustSearchKeyword } from '../src/core/rust-engine/store-members/keyword.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const ENV_KEY = 'GBRAIN_FTS_LANGUAGE';

beforeEach(() => {
  delete process.env[ENV_KEY];
  resetFtsLanguageCache();
});

afterEach(() => {
  delete process.env[ENV_KEY];
  resetFtsLanguageCache();
});

describe('getFtsLanguage', () => {
  test('defaults to english when env is unset', () => {
    expect(getFtsLanguage()).toBe('english');
  });

  test('defaults to english when env is empty string', () => {
    process.env[ENV_KEY] = '';
    expect(getFtsLanguage()).toBe('english');
  });

  test('defaults to english when env is whitespace', () => {
    process.env[ENV_KEY] = '   ';
    expect(getFtsLanguage()).toBe('english');
  });

  test('reads valid pt_br config', () => {
    process.env[ENV_KEY] = 'pt_br';
    expect(getFtsLanguage()).toBe('pt_br');
  });

  test('reads valid simple language name', () => {
    process.env[ENV_KEY] = 'spanish';
    expect(getFtsLanguage()).toBe('spanish');
  });

  test('reads name with underscores and digits', () => {
    process.env[ENV_KEY] = 'custom_lang_v2';
    expect(getFtsLanguage()).toBe('custom_lang_v2');
  });

  test('rejects names with quotes (SQL injection guard)', () => {
    process.env[ENV_KEY] = "english'; DROP TABLE pages; --";
    expect(getFtsLanguage()).toBe('english');
  });

  test('rejects names with spaces', () => {
    process.env[ENV_KEY] = 'pt br';
    expect(getFtsLanguage()).toBe('english');
  });

  test('rejects names with hyphens', () => {
    process.env[ENV_KEY] = 'pt-br';
    expect(getFtsLanguage()).toBe('english');
  });

  test('rejects names starting with digit', () => {
    process.env[ENV_KEY] = '1lang';
    expect(getFtsLanguage()).toBe('english');
  });

  test('rejects uppercase (Postgres config names are lowercase)', () => {
    process.env[ENV_KEY] = 'English';
    expect(getFtsLanguage()).toBe('english');
  });

  test('caches after first read', () => {
    process.env[ENV_KEY] = 'pt_br';
    expect(getFtsLanguage()).toBe('pt_br');

    // Mutate env after first read \u2014 cached value wins.
    process.env[ENV_KEY] = 'spanish';
    expect(getFtsLanguage()).toBe('pt_br');
  });

  test('resetFtsLanguageCache clears cache', () => {
    process.env[ENV_KEY] = 'pt_br';
    expect(getFtsLanguage()).toBe('pt_br');

    resetFtsLanguageCache();
    process.env[ENV_KEY] = 'spanish';
    expect(getFtsLanguage()).toBe('spanish');
  });

  test('trims surrounding whitespace from valid value', () => {
    process.env[ENV_KEY] = '  pt_br  ';
    expect(getFtsLanguage()).toBe('pt_br');
  });

  test('GST-6937 A1: non-English Spanish stopwords are filtered before RARITY_MAX_KEYWORD_TERMS on PGLite while Rust refuses non-English', async () => {
    process.env[ENV_KEY] = 'spanish';
    resetFtsLanguageCache();
    // Rust keyword arm explicitly refuses non-English FTS configurations.
    await expect(rustSearchKeyword({} as never, 'el informe quokka', { limit: 5, orFallback: true })).rejects.toThrow(/spanish/i);

    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    try {
      for (let i = 1; i <= 15; i++) {
        await engine.putPage(`notes/es-${i}`, { type: 'note', title: `Informe ${i}`, compiled_truth: `El informe semanal del equipo revisa el informe y el proyecto ${i}.` });
        await installFixtureChunks(engine, `notes/es-${i}`, [{ chunk_index: 0, chunk_text: `El informe semanal del equipo revisa el informe y el proyecto ${i}.`, chunk_source: 'compiled_truth' }]);
      }
      await engine.putPage('notes/es-quokka', { type: 'note', title: 'Quokka', compiled_truth: 'Observaciones de campo sobre quokka.' });
      await installFixtureChunks(engine, 'notes/es-quokka', [{ chunk_index: 0, chunk_text: 'Observaciones de campo sobre quokka.', chunk_source: 'compiled_truth' }]);
      // 20 distinct raw tokens (11 Spanish stopwords + 9 content terms including 'quokka').
      const q = 'Que dijo el equipo en la reunion semanal para los planes sobre el proyecto con una nota por del las quokka';
      const rows = await engine.searchKeyword(q, { limit: 10, orFallback: true });
      expect(rows[0]?.slug).toBe('notes/es-quokka');
      expect((rows[0] as { keyword_rarity_ranked?: boolean }).keyword_rarity_ranked).toBe(true);
    } finally {
      await engine.disconnect();
    }
  }, 120_000);
});
