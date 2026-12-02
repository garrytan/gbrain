import { describe, expect, test } from 'bun:test';
import { inferLinkType } from '../src/core/link-extraction.ts';

const t = (pt: string, ctx: string, slug: string, tt: string) => inferLinkType(pt as any, ctx, ctx, slug, tt);
const F = 'Jane Doe founded Acme Robotics in 2024.';

describe('role verbs need an entity subject and a non-slack target (#10921)', () => {
  test('document pages do not type role edges', () => {
    expect(t('source', F, 'people/jane-doe', 'person')).toBe('mentions');
    expect(t('source', F, 'companies/acme-robotics', 'company')).toBe('mentions');
    expect(t('conversation', 'Bob Example works at Acme Robotics.', 'companies/acme-robotics', 'company')).toBe('mentions');
    expect(t('note', F, 'people/jane-doe', 'person')).toBe('mentions');
    expect(t('concept', F, 'people/jane-doe', 'person')).toBe('mentions');
    expect(t('event', F, 'companies/acme-robotics', 'company')).toBe('mentions');
  });
  test('slack target stays a mention', () => {
    expect(t('company', F, 'slack/c0example/2026-01-05', 'slack')).toBe('mentions');
  });
  test('controls keep their roles', () => {
    expect(t('person', F, 'companies/acme-robotics', 'company')).toBe('founded');
    expect(t('source', F, 'meetings/2026-01-05-acme-call', 'meeting')).toBe('mentions');
  });
});
