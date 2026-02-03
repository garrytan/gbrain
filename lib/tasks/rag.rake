namespace :rag do
  desc "Sync RAG - the ONE task for all RAG maintenance (idempotent, safe to run anytime)"
  task sync: :environment do
    include GracefulShutdown

    puts "=== RAG Sync ==="
    puts ""

    # Step 1: Clean orphaned blog_post ContentSources
    puts "Step 1: Cleaning orphaned blog_post sources..."
    orphans_removed = 0

    post_urls = Post.published.map { |p| [p.id, "https://garryslist.org/posts/#{p.slug}"] }.to_h

    ContentSource.where(source_type: :blog_post).find_each do |cs|
      break if should_stop?

      post_id = cs.metadata["post_id"]&.to_i
      next unless post_id

      expected_url = post_urls[post_id]

      if expected_url.nil? || cs.source_url != expected_url
        puts "  Removing orphan ##{cs.id} (#{cs.source_url.to_s.split('/').last.to_s.truncate(40)})"
        delete_content_source_with_dependencies(cs)
        orphans_removed += 1
      end
    end
    puts "  Removed #{orphans_removed} orphaned sources"

    # Step 2: Sync published blog posts
    puts ""
    puts "Step 2: Syncing published posts..."
    post_results = BlogPostRagService.sync_all
    puts "  Posts synced: #{post_results[:synced]}, skipped: #{post_results[:skipped]}, failed: #{post_results[:failed]}"

    # Step 3: Add chunks to worthy sources missing them
    puts ""
    puts "Step 3: Adding chunks to worthy sources..."
    sources_needing_chunks = ContentSource
      .where(garrylist_worthy: true)
      .where.not(source_type: :blog_post)
      .where(crawl_status: :crawl_complete)
      .where.not(raw_content: nil)
      .left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .distinct

    total = sources_needing_chunks.count
    puts "  #{total} worthy sources need chunking..."

    processed = 0
    errors = 0

    sources_needing_chunks.find_each do |source|
      break if should_stop?

      puts "  [#{processed + 1}/#{total}] Adding chunks: #{source.title&.truncate(40) || source.source_url&.truncate(40)}"
      begin
        ContentIngestionService.new(source).ingest
        processed += 1
      rescue => e
        errors += 1
        puts "    ERROR: #{e.message}"
      end
      sleep 0.05
    end
    puts "  Added chunks to #{processed} sources (#{errors} errors)"

    # Step 4: Remove chunks from non-worthy sources
    puts ""
    puts "Step 4: Removing chunks from non-worthy sources..."
    orphaned_sources = ContentSourceJudge.sources_with_orphaned_chunks
    orphaned_count = orphaned_sources.count

    if orphaned_count > 0
      chunk_count = ContentChunk.where(content_source: orphaned_sources).count
      puts "  Removing #{chunk_count} chunks from #{orphaned_count} non-worthy sources..."
      ContentChunk.where(content_source: orphaned_sources).delete_all
      orphaned_sources.update_all(last_embedded_at: nil)
    else
      puts "  No non-worthy chunks to remove"
    end

    # Step 5: Re-chunk stale sources (updated since last embed)
    puts ""
    puts "Step 5: Re-chunking stale sources..."
    stale_sources = ContentSource
      .where(garrylist_worthy: true)
      .joins(:content_chunks)
      .where("content_sources.updated_at > content_sources.last_embedded_at")
      .distinct

    stale_count = stale_sources.count
    if stale_count > 0
      puts "  #{stale_count} sources have stale embeddings..."
      stale_processed = 0
      stale_errors = 0

      stale_sources.find_each do |source|
        break if should_stop?

        puts "  [#{stale_processed + 1}/#{stale_count}] Re-chunking: #{source.title&.truncate(40) || source.source_type}"
        begin
          # Delete old chunks and re-ingest
          source.content_chunks.delete_all
          ContentIngestionService.new(source).ingest
          stale_processed += 1
        rescue => e
          stale_errors += 1
          puts "    ERROR: #{e.message}"
        end
        sleep 0.05
      end
      puts "  Re-chunked #{stale_processed} sources (#{stale_errors} errors)"
    else
      puts "  No stale sources"
    end

    # Step 6: Remove orphaned chunks (no source)
    puts ""
    puts "Step 6: Removing orphaned chunks..."
    orphaned = ContentChunk.left_joins(:content_source).where(content_sources: { id: nil })
    count = orphaned.count
    if count > 0
      orphaned.delete_all
      puts "  Removed #{count} orphaned chunks"
    else
      puts "  No orphaned chunks"
    end

    # Step 7: Embed any chunks missing embeddings
    puts ""
    puts "Step 7: Embedding chunks with missing embeddings..."
    missing = ContentChunk.where(embedding: nil)
    missing_count = missing.count

    if missing_count > 0
      puts "  #{missing_count} chunks need embeddings..."
      embed_processed = 0
      embed_errors = 0

      missing.find_each do |chunk|
        break if should_stop?

        embed_processed += 1
        print "\r  [#{embed_processed}/#{missing_count}] Embedding... "

        begin
          embedding = EmbeddingService.embed(chunk.chunk_text)
          if embedding
            chunk.update!(embedding: embedding)
          else
            embed_errors += 1
          end
        rescue => e
          embed_errors += 1
          puts "\n    ERROR: #{e.message}"
        end
        sleep 0.05
      end
      puts "\n  Embedded #{embed_processed - embed_errors} chunks (#{embed_errors} errors)"
    else
      puts "  All chunks have embeddings"
    end

    # Final verification
    puts ""
    puts "=== Verification ==="
    verify_rag_state

    puts ""
    puts "=== Sync Complete ==="
    puts "Total: #{ContentSource.count} sources, #{ContentChunk.count} chunks"
  end

  desc "NUCLEAR: Delete all chunks and rebuild from scratch (debug only)"
  task nuke: :environment do
    include GracefulShutdown

    puts "=== NUCLEAR RAG REBUILD ==="
    puts ""
    puts "This will DELETE all #{ContentChunk.count} chunks and rebuild WORTHY sources only."
    puts "Press Ctrl+C within 5 seconds to abort..."
    sleep 5

    # Step 1: Delete all chunks and reset tracking fields
    puts ""
    puts "Step 1: Deleting all chunks..."
    ContentChunk.delete_all
    ContentSource.update_all(last_embedded_at: nil, content_hash: nil)
    puts "  Done. Chunks: #{ContentChunk.count}"

    # Step 2: Clean orphaned blog_post ContentSources
    puts ""
    puts "Step 2: Cleaning orphaned blog_post sources..."
    orphans_removed = 0

    post_urls = Post.published.map { |p| [p.id, "https://garryslist.org/posts/#{p.slug}"] }.to_h

    ContentSource.where(source_type: :blog_post).find_each do |cs|
      break if should_stop?

      post_id = cs.metadata["post_id"]&.to_i
      next unless post_id

      expected_url = post_urls[post_id]

      if expected_url.nil? || cs.source_url != expected_url
        puts "  Removing orphan ##{cs.id} (#{cs.source_url.to_s.split('/').last.to_s.truncate(40)})"
        delete_content_source_with_dependencies(cs)
        orphans_removed += 1
      end
    end
    puts "  Removed #{orphans_removed} orphaned sources"

    # Step 3: Rebuild blog posts
    puts ""
    puts "Step 3: Rebuilding blog post chunks..."
    Post.published.find_each do |post|
      break if should_stop?
      print "\r  Processing post #{post.id}..."
      BlogPostRagService.sync_post(post)
    end
    puts "\n  Blog post chunks: #{ContentChunk.joins(:content_source).where(content_sources: { source_type: :blog_post }).count}"

    # Step 4: Rebuild WORTHY content only
    puts ""
    puts "Step 4: Rebuilding worthy content chunks..."
    sources = ContentSource
      .where(garrylist_worthy: true)
      .where.not(source_type: :blog_post)
      .where.not(raw_content: [nil, ""])

    total = sources.count
    processed = 0
    errors = 0

    sources.find_each do |source|
      break if should_stop?
      processed += 1
      print "\r  [#{processed}/#{total}] #{source.title&.truncate(40) || source.source_type}...          "

      begin
        ContentIngestionService.new(source).ingest
      rescue => e
        errors += 1
        puts "\n    ERROR: #{e.message}"
      end
      sleep 0.05
    end

    # Step 5: Index ContentMedia extracted_text (already filters by worthy)
    puts ""
    puts "Step 5: Indexing ContentMedia text..."
    indexer = ContentMediaIndexer.new(verbose: true)
    media_results = indexer.index_all
    puts "  Processed: #{media_results[:processed]}, Errors: #{media_results[:errors]}"
    puts "  By type: #{media_results[:by_type]}"

    puts "\n"
    puts "=== Complete ==="
    puts "  Total chunks: #{ContentChunk.count}"
    puts "  With embeddings: #{ContentChunk.where.not(embedding: nil).count}"
    puts "  Missing embeddings: #{ContentChunk.where(embedding: nil).count}"

    if ContentChunk.where(embedding: nil).count > 0
      puts ""
      puts "Run 'rake rag:sync' to fix missing embeddings."
    end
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
    puts "Worthiness (ContentSource.garrylist_worthy):"
    puts "  Worthy (true): #{ContentSource.where(garrylist_worthy: true).count}"
    puts "  Not worthy (false): #{ContentSource.where(garrylist_worthy: false).count}"
    puts "  Unset (nil): #{ContentSource.where(garrylist_worthy: nil).count}"
    puts ""
    puts "XPost Classification:"
    puts "  Political (garrylist_worthy): #{XPost.where(garrylist_worthy: true).count}"
    puts "  Not political: #{XPost.where(garrylist_worthy: false).count}"
    puts "  Unclassified: #{XPost.where(garrylist_worthy: nil).count}"
    puts ""
    puts "Content Bundles (post generation):"
    puts "  Post-worthy: #{ContentBundle.where(post_worthy: true).count}"
    puts "  Not post-worthy: #{ContentBundle.where(post_worthy: false).count}"
    puts "  Unevaluated: #{ContentBundle.where(post_worthy: nil).count}"
    puts ""
    puts "Content Chunks: #{ContentChunk.count}"
    puts "  By source type:"
    ContentChunk
      .joins(:content_source)
      .group("content_sources.source_type")
      .count
      .each do |type, count|
        puts "    #{type}: #{count}"
      end
    puts ""
    puts "  ContentMedia chunks (from extracted_text):"
    media_chunks = ContentChunk.where.not(content_media_id: nil)
                    .joins("JOIN content_media ON content_chunks.content_media_id = content_media.id")
                    .group("content_media.media_type")
                    .count
    if media_chunks.any?
      media_chunks.each do |type, count|
        puts "    #{type}: #{count}"
      end
    else
      puts "    (none)"
    end
    puts ""

    # Issue summary
    verify_rag_state
  end

  desc "Verify RAG chunk consistency"
  task verify: :environment do
    puts "=== RAG Verification ==="
    puts ""
    verify_rag_state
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

  # Helper to delete ContentSource with all FK dependencies
  def delete_content_source_with_dependencies(cs)
    ActiveRecord::Base.transaction do
      ContentChunk.where(content_source_id: cs.id).delete_all

      media_ids = ContentMedia.where(content_source_id: cs.id).pluck(:id)
      if media_ids.any?
        ContentMedia.where(id: media_ids).update_all(duplicate_of_id: nil, thumbnail_id: nil)
        ContentMedia.where(id: media_ids).delete_all
      end

      ContentBundleItem.where(content_source_id: cs.id).delete_all
      TweetLink.where(linked_content_id: cs.id).delete_all
      TweetLink.where(tweet_id: cs.id).delete_all
      ContentBundle.where(root_content_source_id: cs.id).update_all(root_content_source_id: nil)
      ContentSource.where(parent_content_source_id: cs.id).update_all(parent_content_source_id: nil)
      XPost.where(content_source_id: cs.id).update_all(content_source_id: nil)
      ArticleCrawl.where(content_source_id: cs.id).delete_all

      cs.delete
    end
  end

  # Shared verification logic
  def verify_rag_state
    issues = []

    # 1. Worthy sources missing chunks
    needs_chunks = ContentSource
      .where(garrylist_worthy: true)
      .where.not(source_type: :blog_post)
      .where(crawl_status: :crawl_complete)
      .where.not(raw_content: nil)
      .left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .distinct
      .count

    if needs_chunks > 0
      issues << "#{needs_chunks} worthy sources missing chunks"
    end
    puts "Worthy sources missing chunks: #{needs_chunks}"

    # 2. Non-worthy sources with chunks
    orphaned_sources = ContentSourceJudge.sources_with_orphaned_chunks.count
    if orphaned_sources > 0
      issues << "#{orphaned_sources} non-worthy sources have chunks"
    end
    puts "Non-worthy sources with chunks: #{orphaned_sources}"

    # 3. Orphaned chunks (no source)
    orphaned_chunks = ContentChunk.left_joins(:content_source).where(content_sources: { id: nil }).count
    if orphaned_chunks > 0
      issues << "#{orphaned_chunks} orphaned chunks"
    end
    puts "Orphaned chunks: #{orphaned_chunks}"

    # 4. Stale embeddings
    stale = ContentSource
      .joins(:content_chunks)
      .where("content_sources.updated_at > content_sources.last_embedded_at")
      .distinct
      .count

    if stale > 0
      issues << "#{stale} sources with stale embeddings"
    end
    puts "Stale embeddings: #{stale}"

    # 5. Missing embeddings
    missing_embeddings = ContentChunk.where(embedding: nil).count
    if missing_embeddings > 0
      issues << "#{missing_embeddings} chunks missing embeddings"
    end
    puts "Chunks missing embeddings: #{missing_embeddings}"

    puts ""
    if issues.empty?
      puts "✓ No issues found!"
    else
      puts "Issues found:"
      issues.each { |i| puts "  - #{i}" }
      puts ""
      puts "Run 'rake rag:sync' to fix."
    end
  end
end
