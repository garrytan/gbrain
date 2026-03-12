# frozen_string_literal: true

namespace :writing_samples do
  desc "Backfill RAG ingestion for existing writing samples that have content but no chunks"
  task backfill_rag: :environment do
    sources = ContentSource.where(source_type: :writing_sample)
                           .where.not(raw_content: [nil, ""])
                           .left_joins(:content_chunks)
                           .where(content_chunks: { id: nil })

    total = sources.count
    puts "[writing_samples:backfill_rag] Found #{total} writing samples to ingest"

    ingested = 0
    skipped = 0

    sources.find_each do |source|
      # Ensure worthy for RAG
      source.update_column(:garrylist_worthy, true) unless source.garrylist_worthy?

      result = ContentIngestionService.new(source).ingest
      if result
        ingested += 1
        puts "  [#{ingested}/#{total}] Ingested source ##{source.id}: #{source.title&.truncate(60)}"
      else
        skipped += 1
        puts "  [SKIP] Source ##{source.id}: #{source.title&.truncate(60)}"
      end
    rescue => e
      skipped += 1
      puts "  [ERROR] Source ##{source.id}: #{e.class}: #{e.message}"
    end

    puts "[writing_samples:backfill_rag] Done. Ingested: #{ingested}, Skipped: #{skipped}"
  end
end
