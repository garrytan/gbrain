/**
 * #12572: whether an exported code page (exported-code-page.ts) may be stored through importCodeFile, which runs none of
 * the content gates of a Markdown import. Classic import, managed import and managed sync all ask here. A page any gate
 * would act on keeps the Markdown import, where those gates apply.
 */
import type { BrainEngine } from './engine.ts';
import { exportedCodePage, type ExportedCodePage } from './exported-code-page.ts';
import { GATE_OWNED_FRONTMATTER_KEYS, assessImportSanity, loadImportSanityConfig, purgedContentRefusal, type ContentRefusal } from './import-screen.ts';
import { applyTrustAllowRules } from './trust/allow-rules.ts';
import { assessPageForGate, DEFAULT_WRITE_GATE_CONFIG, type WriteGateInput } from './write-gate.ts';
import { ATOMS_SCAN_HASH_KEY } from './utils.ts';

export type ExportedCodeAdmission = { exported: ExportedCodePage; writeGate: WriteGateInput } | { exported: null; refusal?: ContentRefusal };

export async function admitExportedCodePage(engine: BrainEngine, input: {
  content: string;
  sourcePath: string;
  sourceId: string;
  writeGate: (frontmatter: Record<string, unknown>) => Promise<WriteGateInput>;
}): Promise<ExportedCodeAdmission> {
  const { sourcePath, sourceId } = input;
  const exported = exportedCodePage(input.content, sourcePath);
  if (!exported) return { exported: null };
  const { page } = exported;
  const [purged] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM page_purges WHERE source_id=$1 AND content_hash=ANY($2::text[]) LIMIT 1', [sourceId, exported.purgeHashes]);
  if (purged) return { exported: null, refusal: purgedContentRefusal(sourcePath, purged.slug) };
  if (GATE_OWNED_FRONTMATTER_KEYS.some(key => key !== ATOMS_SCAN_HASH_KEY && Object.hasOwn(page.frontmatter, key))) return { exported: null };
  const sanity = await loadImportSanityConfig(engine);
  if (!sanity.disabled && assessImportSanity(page, sanity).shouldQuarantine) return { exported: null };
  const writeGate = await input.writeGate(page.frontmatter);
  const gate = await applyTrustAllowRules(engine, assessPageForGate(page, writeGate, sanity.writeGate ?? DEFAULT_WRITE_GATE_CONFIG),
    { sourceId, sourceUri: writeGate.origin?.source_uri ?? null });
  return gate.verdict === 'allow' ? { exported, writeGate } : { exported: null };
}
