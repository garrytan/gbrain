import { describe, expect, test } from 'bun:test';
import { chunkCodeText } from '../../src/core/chunkers/code.ts';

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

describe('#12309 class parent chunk keeps the class own text', () => {
  test('python class docstring and fields reach a chunk', async () => {
    const text = (await chunkCodeText(py, 'reconcile.py')).map(c => c.text).join('\n');
    expect(text).toContain('amounts in cents');
    expect(text).toContain('amount_cents: int');
  });
  test('java class fields reach a chunk', async () => {
    const text = (await chunkCodeText(java, 'Ledger.java')).map(c => c.text).join('\n');
    expect(text).toContain('openBalanceCents = 0');
  });
});
