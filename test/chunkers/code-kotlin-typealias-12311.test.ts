import { describe, expect, test } from 'bun:test';
import { chunkCodeText } from '../../src/core/chunkers/code.ts';
const source = `package app.ledger

typealias Cents = Long

fun total(entries: List<Cents>): Cents = entries.sum()
`;

describe('Kotlin typealias chunks (#12311)', () => {
  test('type alias gets a named type chunk alongside functions', async () => {
    const chunks = await chunkCodeText(source, 'Ledger.kt');
    const alias = chunks.find(c => c.text.includes('typealias Cents'));
    expect(alias?.metadata?.symbolName).toBe('Cents');
    expect(alias?.metadata?.symbolType).toBe('type');
    expect(chunks.some(c => c.metadata?.symbolName === 'total')).toBe(true);
  });
});
