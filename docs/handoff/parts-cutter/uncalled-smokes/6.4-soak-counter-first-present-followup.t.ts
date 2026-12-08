// smoke-format: verbatim
// First-present semantic PGLite smoke body for the 6.4 doctor checkpoint reader.
// smoke: readSoakCounterRows
  readSoakCounterRows: async () => {
    // Returns the stored counter object only for requested days of the requested operation; missing days, other operations, and unrequested rows are absent.
    const op = 'smoke-readSoakCounterRows';
    const other = 'smoke-readSoakCounterRows-other';
    const put = (name: string, day: string, counts: Record<string, unknown>) => engine.executeRaw(
      `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)`,
      [name, day, JSON.stringify([counts])]);
    try {
      await put(op, '2026-06-03', { day: '2026-06-03', repair_apply: 4, needs_human: 2 });
      await put(op, '2026-06-04', { day: '2026-06-04', retry_held: 1 });
      await put(op, '2026-06-05', { day: '2026-06-05', repair_apply: 99 });
      await put(other, '2026-06-03', { day: '2026-06-03', repair_apply: 77 });
      const rows = await engine.readSoakCounterRows(op, ['2026-06-04', '2026-06-03', '2026-06-02', '2026-06-03']);
      expect(Object.fromEntries(rows.map(row => [String(row.day), row]))).toEqual({
        '2026-06-03': { day: '2026-06-03', repair_apply: 4, needs_human: 2 },
        '2026-06-04': { day: '2026-06-04', retry_held: 1 },
      });
      expect(await engine.readSoakCounterRows(op, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, other]]);
    }
  },
// end smoke: readSoakCounterRows
