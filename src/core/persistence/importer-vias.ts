/** Provenance of the local importers whose pages carry speaker and transcript-layout trust. Its own module, without imports, so trust/channel.ts can read it while config.ts still loads. */
export const TRUSTED_IMPORTER_VIAS: readonly string[] = ['cli:transcripts-ingest', 'cli:transcripts-archive'];
