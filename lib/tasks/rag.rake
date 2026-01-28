namespace :rag do
  desc "Rebuild all RAG embeddings (idempotent - safe to run anytime)"
  task rebuild: :environment do
    puts "=== RAG Rebuild ==="
    puts ""

    # Step 1: Sync published posts to RAG
    puts "Syncing published posts..."
    post_results = BlogPostRagService.sync_all
    puts "  Posts synced: #{post_results[:synced]}, skipped: #{post_results[:skipped]}, failed: #{post_results[:failed]}"

    # Step 2: Generate embeddings for all sources missing them
    sources_needing_embedding = ContentSource.left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .or(ContentSource.where(last_embedded_at: nil))
      .distinct

    total = sources_needing_embedding.count
    puts ""
    puts "Generating embeddings for #{total} sources..."

    processed = 0
    errors = 0

    sources_needing_embedding.find_each do |source|
      print "\r  [#{processed + 1}/#{total}] #{source.title&.truncate(50) || source.source_url.truncate(50)}..."
      begin
        ContentIngestionService.new(source).ingest
        processed += 1
      rescue => e
        errors += 1
        puts "\n  ERROR on #{source.id}: #{e.message}"
      end
      sleep 0.05 # Light rate limiting
    end

    puts "\n"
    puts "=== Complete ==="
    puts "Sources processed: #{processed}"
    puts "Errors: #{errors}"
    puts ""
    puts "Total in RAG: #{ContentSource.count} sources, #{ContentChunk.count} chunks"
  end

  desc "Show RAG statistics"
  task stats: :environment do
    puts "=== RAG Statistics ==="
    puts ""
    puts "Content Sources:"
    ContentSource.source_types.keys.each do |type|
      count = ContentSource.where(source_type: type).count
      puts "  #{type}: #{count}" if count > 0
    end
    puts "  Total: #{ContentSource.count}"
    puts ""
    puts "Content Chunks: #{ContentChunk.count}"
    puts "Embedded: #{ContentChunk.embedded.count}"
    puts "Sources needing embedding: #{ContentSource.left_joins(:content_chunks).where(content_chunks: { id: nil }).count}"
  end

  desc "Search RAG content"
  task :search, [:query] => :environment do |t, args|
    unless args[:query].present?
      puts "Usage: rails rag:search[query]"
      exit 1
    end

    results = ContentChunk.search(args[:query], limit: 5)

    puts "=== Results for '#{args[:query]}' ==="
    results.each_with_index do |chunk, i|
      source = chunk.content_source
      puts "#{i + 1}. [#{source.source_type}] #{source.title}"
      puts "   #{chunk.chunk_text.truncate(150)}"
      puts ""
    end
  end
end
