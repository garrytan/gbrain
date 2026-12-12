/**
 * The keyless-continue notice and the no-provider hint `gbrain init` prints. The upgrade commands depend on the
 * engine: `init --force --pglite` rewrites config.json to a new PGLite brain, so a Rust brain (which cannot be
 * upgraded in place) never gets it; its guidance names no init command that moves the brain off its store.
 */
export type KeylessEngine = 'pglite' | 'rust';

/** Emit the "no embedding provider" message + paste-ready setup. Keyless continue leads (it always works); key setup follows for the upgrade. */
export function printNoEmbeddingProviderHint(engine: KeylessEngine, typos: Array<{ userSet: string; suggested: string }>): void {
  console.error('\nNo embedding provider configured.');
  console.error('Continue without one (keyless — keyword search + memory your agent writes):');
  if (engine === 'rust') {
    console.error('  gbrain init --rust --no-embedding');
    console.error('  (semantic search cannot be enabled on an existing Rust brain yet; start a new Rust store with a key set)');
  } else {
    console.error('  gbrain init --pglite --no-embedding');
    console.error('  (enable semantic search later by re-running with a key:');
    console.error('   gbrain init --force --pglite --embedding-model <id>)');
  }
  console.error('');
  console.error('Or set a key to upgrade capabilities:');
  console.error('  export VOYAGE_API_KEY=pa-…        # semantic search (voyage:voyage-4, 1024d) — default');
  console.error('  export OPENAI_API_KEY=sk-…        # semantic search (1536d) + automatic fact extraction');
  console.error('  export ANTHROPIC_API_KEY=sk-ant-… # automatic fact extraction (no embeddings API)');
  console.error(`Then re-run: gbrain init ${engine === 'rust' ? '--rust' : '--pglite'}`);
  console.error('');
  console.error('Or pick explicitly:');
  console.error(`  gbrain init ${engine === 'rust' ? '--rust' : '--pglite'} --embedding-model voyage:voyage-4`);
  // D13: surface near-miss env vars (e.g. OPENAPI_API_KEY → OPENAI_API_KEY).
  if (typos.length > 0) {
    console.error('');
    for (const t of typos) {
      console.error(`Note: detected ${t.userSet}; did you mean ${t.suggested}?`);
    }
  }
}

/** Loud keyless-continue notice for the no-keys default path. The PGLite upgrade
 *  command is `init --force` re-init, NOT `config set embedding_model` — that
 *  key is a schema-sizing file-plane field that `gbrain config set` refuses
 *  (it would be a silent no-op), so pointing users there is a dead end. */
export function printKeylessContinueNotice(engine: KeylessEngine): void {
  const upgrade = engine === 'rust'
    ? '  search cannot be enabled on this Rust brain in place yet (an in-place embedding\n' +
      '  upgrade is not available); it needs a new Rust store created with an embedding model.'
    : '  search needs a re-run:\n' +
      '  `gbrain init --force --pglite --embedding-model <id>` (re-imports via `gbrain sync`).';
  console.error(
    'No provider keys detected — continuing in keyless mode:\n' +
    '  keyword search + memory your agent writes down itself. Everything works.\n' +
    '  One optional key upgrades capabilities — OpenAI: semantic search + automatic\n' +
    '  fact extraction; Voyage: semantic search; Anthropic: fact extraction.\n' +
    '  Fact extraction activates as soon as the key is set (no re-init); semantic\n' +
    upgrade,
  );
}
