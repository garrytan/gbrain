/**
 * Built-in pure reference library adapters.
 */
import type { LibraryAdapter } from '../types.ts';
import { newspaperOcrAdapter } from './newspaper-ocr.ts';
import { wikiRevisionAdapter } from './wiki-revision.ts';

export const BUILTIN_LIBRARY_ADAPTERS: readonly LibraryAdapter[] = [
  newspaperOcrAdapter,
  wikiRevisionAdapter,
];

export function getBuiltinLibraryAdapter(adapterId: string): LibraryAdapter | null {
  return BUILTIN_LIBRARY_ADAPTERS.find((a) => a.id === adapterId) ?? null;
}
