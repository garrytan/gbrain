import { expect, test } from 'bun:test';
import {
  COMPILED_BLOCK_BEGIN, COMPILED_BLOCK_END, compiledCoreRevision, compiledHeaderInfo,
} from '../src/core/context/compiled-core.ts';

const header = '<!-- gbrain:compiled-context digest=sha256:fa target=hermes budget=900 core_revision=de -->';

test('a selected whole body with a fenced delimiter example keeps its leading revision', () => {
  const body = [header, '', '```md', COMPILED_BLOCK_BEGIN, COMPILED_BLOCK_END, '```'].join('\n');
  expect(compiledHeaderInfo(body)?.coreRevision).toBe('de');
  expect(compiledCoreRevision(body, { isSplice: false })).toBe('de');
});

test('explicit splice and auto detection still read the managed header', () => {
  const doc = [header, COMPILED_BLOCK_BEGIN, header.replace('=de ', '=ba '), COMPILED_BLOCK_END].join('\n');
  expect(compiledCoreRevision(doc, { isSplice: true })).toBe('ba');
  expect(compiledCoreRevision(doc)).toBe('ba');
});
