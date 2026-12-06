// smoke-format: verbatim
// smoke: listFactRelinkOutcomes
  listFactRelinkOutcomes: async () => {
    // Lists the stored relink outcome of each given fact in one source, narrowed to the given outcomes, in fact-id order; a fact with another outcome, one with no attempt, another source's attempt and an empty id or outcome list are out.
    const source = 'smoke-listfactrelinkoutcomes';
    const other = 'smoke-listfactrelinkoutcomes-other';
    const base = 910_000_000 + Math.floor(Math.random() * 1_000_000) * 10;
    const [a, b, c, d, none] = [base + 1, base + 2, base + 3, base + 4, base + 5] as const;
    const attempt = (src: string, id: number, outcome: string) => engine.executeRaw(
      `INSERT INTO fact_relink_attempts (source_id, fact_id, outcome, reason, tier, model, target_slug, run_id, attempted_at) VALUES ($1, $2, $3, NULL, NULL, NULL, NULL, NULL, now())`,
      [src, id, outcome]);
    try {
      await attempt(source, d, 'conversation_unresolved');
      await attempt(source, b, 'linked');
      await attempt(source, a, 'conversation_unresolved');
      await attempt(source, c, 'no_match');
      await attempt(other, a, 'linked');
      expect(await engine.listFactRelinkOutcomes(source, [d, c, b, a, none], ['conversation_unresolved', 'linked'])).toEqual([
        { fact_id: a, outcome: 'conversation_unresolved' }, { fact_id: b, outcome: 'linked' }, { fact_id: d, outcome: 'conversation_unresolved' },
      ]);
      expect(await engine.listFactRelinkOutcomes(source, [a, b, c, d], ['no_match'])).toEqual([{ fact_id: c, outcome: 'no_match' }]);
      expect(await engine.listFactRelinkOutcomes(other, [a, b, c, d], ['linked', 'no_match'])).toEqual([{ fact_id: a, outcome: 'linked' }]);
      expect(await engine.listFactRelinkOutcomes(source, [none], ['linked', 'no_match', 'conversation_unresolved'])).toEqual([]);
      expect(await engine.listFactRelinkOutcomes(source, [a, b], ['smoke-no-such-outcome'])).toEqual([]);
      expect(await engine.listFactRelinkOutcomes(source, [], ['linked'])).toEqual([]);
      expect(await engine.listFactRelinkOutcomes(source, [a, b], [])).toEqual([]);
      expect(await engine.listFactRelinkOutcomes('smoke-listfactrelinkoutcomes-no-source', [a, b, c, d], ['linked', 'no_match', 'conversation_unresolved'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_relink_attempts WHERE source_id = ANY($1::text[])`, [[source, other]]);
    }
  },
// end smoke: listFactRelinkOutcomes
