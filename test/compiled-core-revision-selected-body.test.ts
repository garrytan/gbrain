import { describe, expect, test } from 'bun:test';
import {
  COMPILED_BLOCK_BEGIN,
  COMPILED_BLOCK_END,
  compiledCoreRevision,
  compiledHeaderInfo,
} from '../src/core/context/compiled-core.ts';

const header = '<!-- gbrain:compiled-context digest=sha256:fa target=hermes budget=900 core_revision=de -->';

describe('#12990: compiledCoreRevision honors explicit isSplice: false', () => {
  test('skips managed-block detection when isSplice is explicitly false even if body mentions splice markers', () => {
    const body = [header, '', '```md', COMPILED_BLOCK_BEGIN, COMPILED_BLOCK_END, '```'].join('\n');
    expect(compiledHeaderInfo(body)?.coreRevision).toBe('de');
    expect(compiledCoreRevision(body, { isSplice: false })).toBe('de');
  });

  test('still reads managed block when isSplice is omitted or true', () => {
    const doc = [header, COMPILED_BLOCK_BEGIN, header.replace('core_revision=de', 'core_revision=ab'), COMPILED_BLOCK_END].join('\n');
    expect(compiledCoreRevision(doc)).toBe('ab');
    expect(compiledCoreRevision(doc, { isSplice: true })).toBe('ab');
  });
});
