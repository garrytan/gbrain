import { describe, expect, test } from 'bun:test';
import { CHUNKER_VERSION, chunkCodeText, estimateTokens, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';

const py = `class Invoice:
    """An invoice line as the ledger stores it: amounts in cents."""
    amount_cents: int

    def total(self) -> int:
        return self.amount_cents
`;

const java = `public class Ledger {
    private int openBalanceCents = 0;

    public int total() {
        return openBalanceCents;
    }
}
`;

const ts = `export class PricingTable {
  // Pricing invariants: all amounts stay in integer cents.
  static { console.log('pricing-init'); }

  compute(cents: number): number {
    return cents + Math.round((cents * 825) / 10000);
  }
}
`;

describe('#12309 class parent chunk keeps the class own text', () => {
  test('python class docstring and fields reach a chunk without duplicating methods', async () => {
    const chunks = await chunkCodeText(py, 'reconcile.py');
    const parent = chunks.find(c => c.metadata.symbolName === 'Invoice' && c.metadata.symbolType === 'class');
    expect(parent).toBeDefined();
    expect(parent!.text).toContain('amounts in cents');
    expect(parent!.text).toContain('amount_cents: int');
    expect(parent!.text).not.toContain('return self.amount_cents');
  });

  test('java and typescript class fields/constants reach the parent chunk', async () => {
    const javaParent = (await chunkCodeText(java, 'Ledger.java')).find(c => c.metadata.symbolName === 'Ledger');
    expect(javaParent?.text).toContain('openBalanceCents = 0');
    expect(javaParent?.text).not.toContain('return openBalanceCents;');

    const tsParent = (await chunkCodeText(ts, 'pricing.ts')).find(c => c.metadata.symbolName === 'PricingTable');
    expect(tsParent?.text).toContain('all amounts stay in integer cents');
    expect(tsParent?.text).toContain("pricing-init");
  });

  test('classes with large field/constant blocks remain bounded by capOversizedChunks', async () => {
    const fields = Array.from({ length: 240 }, (_, i) => `    FIELD_${i}: str = "value_token_${i}_padding_text_for_ceiling_check"`).join('\n');
    const bigPy = `class HugeConstants:\n    """Large class docstring."""\n${fields}\n\n    def ping(self) -> int:\n        return 1\n`;
    const maxChunkTokens = 250;
    const chunks = await chunkCodeText(bigPy, 'huge.py', { maxChunkTokens });
    expect(chunks.some(c => c.text.includes('FIELD_0'))).toBe(true);
    expect(chunks.some(c => c.text.includes('FIELD_239'))).toBe(true);
    for (const c of chunks) {
      expect(estimateTokens(c.text)).toBeLessThanOrEqual(maxChunkTokens + 40);
    }
  });

  test('CHUNKER_VERSION and GRAMMAR_REVISIONS stay unchanged (no classic-sync full-walk hazard)', () => {
    expect(CHUNKER_VERSION).toBe(8);
    expect(GRAMMAR_REVISIONS).toEqual({ lua: 1, typescript: 2, tsx: 2, javascript: 2, python: 2, ruby: 2, elixir: 1, kotlin: 1 });
  });
});
