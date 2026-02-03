namespace :rag do
  desc "Rebuild all RAG embeddings (idempotent - safe to run anytime)"
  task rebuild: :environment do
    puts "=== RAG Rebuild ==="
    puts ""

    # Step 1: Sync published posts to RAG
    puts "Syncing published posts..."
    post_results = BlogPostRagService.sync_all
    puts "  Posts synced: #{post_results[:synced]}, skipped: #{post_results[:skipped]}, failed: #{post_results[:failed]}"

    # Step 2: Sync chunks for all worthy content
    puts ""
    puts "Syncing chunks for worthy content..."
    Rake::Task["rag:sync_worthy"].invoke

    puts ""
    puts "=== Complete ==="
    puts "Total in RAG: #{ContentSource.count} sources, #{ContentChunk.count} chunks"
  end

  desc "Sync chunks for all political content (add missing, remove non-political)"
  task sync_worthy: :environment do
    include GracefulShutdown

    worthy_count = ContentSource.where(garrylist_worthy: true).count
    puts "Found #{worthy_count} political sources"

    # Step 1: Add chunks to worthy sources that are missing them
    sources_needing_chunks = ContentSource
      .where(garrylist_worthy: true)
      .where.not(source_type: :blog_post)
      .where(crawl_status: :crawl_complete)
      .where.not(raw_content: nil)
      .left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .distinct

    total = sources_needing_chunks.count
    puts "  #{total} political sources need chunking..."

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

    # Step 2: Remove chunks from non-political sources
    orphaned_sources = ContentSourceJudge.sources_with_orphaned_chunks
    orphaned_count = orphaned_sources.count

    if orphaned_count > 0
      puts "  Removing chunks from #{orphaned_count} non-political sources..."
      ContentChunk.where(content_source: orphaned_sources).delete_all
      orphaned_sources.update_all(last_embedded_at: nil)
    end

    puts "  Done!"
  end

  desc "Remove all chunks from non-political content"
  task cleanup_unworthy: :environment do
    puts "=== Cleanup Non-Political Chunks ==="

    orphaned_sources = ContentSourceJudge.sources_with_orphaned_chunks
    orphaned_count = orphaned_sources.count

    if orphaned_count > 0
      chunk_count = ContentChunk.where(content_source: orphaned_sources).count
      puts "Removing #{chunk_count} chunks from #{orphaned_count} non-political sources..."
      ContentChunk.where(content_source: orphaned_sources).delete_all
      orphaned_sources.update_all(last_embedded_at: nil)
      puts "Done!"
    else
      puts "No non-political chunks to remove."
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

    # Use direct queries for stats
    needs_chunks = ContentSource
      .where(garrylist_worthy: true)
      .where.not(source_type: :blog_post)
      .where(crawl_status: :crawl_complete)
      .where.not(raw_content: nil)
      .left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .distinct
      .count

    orphaned = ContentSourceJudge.sources_with_orphaned_chunks.count

    puts "Political sources (garrylist_worthy: true): #{ContentSource.where(garrylist_worthy: true).count}"
    puts "Political sources missing chunks: #{needs_chunks}"
    puts "Non-political sources with chunks: #{orphaned}"
  end

  desc "Verify and fix RAG chunk consistency"
  task verify: :environment do
    puts "=== RAG Verification ==="
    puts ""
    issues = []

    # 1. Check for political sources missing chunks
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
      issues << "#{needs_chunks} political sources missing chunks"
    end
    puts "Political sources missing chunks: #{needs_chunks}"

    # 2. Check for non-political sources with chunks (shouldn't have them)
    orphaned_sources = ContentSourceJudge.sources_with_orphaned_chunks.count
    if orphaned_sources > 0
      issues << "#{orphaned_sources} non-political sources have chunks (should be removed)"
    end
    puts "Non-political sources with chunks: #{orphaned_sources}"

    # 3. Check for orphaned chunks (no source)
    orphaned_chunks = ContentChunk.left_joins(:content_source).where(content_sources: { id: nil }).count
    if orphaned_chunks > 0
      issues << "#{orphaned_chunks} orphaned chunks (no source)"
    end
    puts "Orphaned chunks: #{orphaned_chunks}"

    # 4. Check for stale embeddings (source updated after embedding)
    stale = ContentSource
      .joins(:content_chunks)
      .where("content_sources.updated_at > content_sources.last_embedded_at")
      .distinct
      .count

    if stale > 0
      issues << "#{stale} sources may have stale embeddings"
    end
    puts "Potentially stale embeddings: #{stale}"

    puts ""
    if issues.empty?
      puts "✓ No issues found!"
    else
      puts "Issues found:"
      issues.each { |i| puts "  - #{i}" }
      puts ""
      puts "Run 'rake rag:sync_worthy' to fix."
    end
  end

  desc "Full cleanup and sync - ensures all chunks are correct"
  task fix: :environment do
    puts "=== RAG Fix ==="
    puts "This will sync all chunks based on current worthiness."
    puts ""

    # 1. Sync published blog posts
    puts "Step 1: Syncing published posts..."
    post_results = BlogPostRagService.sync_all
    puts "  Posts synced: #{post_results[:synced]}, skipped: #{post_results[:skipped]}, failed: #{post_results[:failed]}"

    # 2. Sync worthy content
    puts ""
    puts "Step 2: Syncing worthy content chunks..."
    Rake::Task["rag:sync_worthy"].invoke

    # 3. Remove orphaned chunks
    puts ""
    puts "Step 3: Removing orphaned chunks..."
    orphaned = ContentChunk.left_joins(:content_source).where(content_sources: { id: nil })
    count = orphaned.count
    if count > 0
      orphaned.delete_all
      puts "  Removed #{count} orphaned chunks"
    else
      puts "  No orphaned chunks"
    end

    # 4. Verify
    puts ""
    Rake::Task["rag:verify"].invoke
  end

  desc "Backfill garrylist_worthy flag on existing data"
  task backfill_worthiness: :environment do
    puts "=== Backfill garrylist_worthy ==="
    puts ""

    # Step 0: Classify unclassified XPosts first
    unclassified_count = XPost.unclassified.count
    if unclassified_count > 0
      puts "Step 0: Classifying #{unclassified_count} unclassified XPosts..."
      puts "  (This uses LLM and may take a while)"
      classifier = XPostClassifierService.new(verbose: true)
      stats = classifier.classify_pending
      puts "  Classified: #{stats[:worthy]} worthy, #{stats[:not_worthy]} not worthy, #{stats[:unclear]} unclear"
      puts ""
    else
      puts "Step 0: No unclassified XPosts (skipped)"
      puts ""
    end

    # Step 1: From worthy XPosts
    puts "Step 1: Propagating from worthy XPosts..."
    count = ContentSource.joins(:x_post)
      .where(x_posts: { garrylist_worthy: true })
      .where(garrylist_worthy: [nil, false])
      .update_all(garrylist_worthy: true)
    puts "  Updated #{count} tweet ContentSources"

    # Step 2: From worthy bundle roots
    puts "Step 2: Propagating from worthy bundle roots..."
    worthy_root_ids = XPost.where(garrylist_worthy: true).pluck(:content_source_id).compact
    bundle_source_ids = ContentBundleItem
      .joins(:content_bundle)
      .where(content_bundles: { root_content_source_id: worthy_root_ids })
      .pluck(:content_source_id)
      .uniq

    count = ContentSource.where(id: bundle_source_ids)
      .where(garrylist_worthy: [nil, false])
      .update_all(garrylist_worthy: true)
    puts "  Updated #{count} bundle item ContentSources"

    # Step 3: Blog posts are always worthy
    puts "Step 3: Marking blog posts as worthy..."
    count = ContentSource.where(source_type: :blog_post)
      .where(garrylist_worthy: [nil, false])
      .update_all(garrylist_worthy: true)
    puts "  Updated #{count} blog post ContentSources"

    puts ""
    puts "=== Backfill Complete ==="
    puts "Total worthy ContentSources: #{ContentSource.where(garrylist_worthy: true).count}"
  end

  desc "NUCLEAR: Delete all chunks and rebuild from scratch"
  task nuke: :environment do
    # IMPORTANT: This task ONLY deletes ContentChunks.
    # DO NOT delete ContentSources, ContentMedia, or any other records.
    # RAG is just an index - we're rebuilding the index, not the source data.
    include GracefulShutdown

    puts "=== NUCLEAR RAG REBUILD ==="
    puts ""
    puts "This will DELETE all #{ContentChunk.count} chunks and rebuild from scratch."
    puts "Press Ctrl+C within 5 seconds to abort..."
    sleep 5

    # Step 1: Delete all chunks and reset tracking fields
    puts ""
    puts "Step 1: Deleting all chunks..."
    ContentChunk.delete_all
    ContentSource.update_all(last_embedded_at: nil, content_hash: nil)
    puts "  Done. Chunks: #{ContentChunk.count}"

    # Step 1.5: Clean up orphaned blog_post ContentSources
    puts ""
    puts "Step 1.5: Cleaning orphaned blog_post sources..."
    orphans_removed = 0

    # Build lookup of current post URLs
    post_urls = Post.published.map { |p| [p.id, "https://garryslist.org/posts/#{p.slug}"] }.to_h

    ContentSource.where(source_type: :blog_post).find_each do |cs|
      post_id = cs.metadata["post_id"]&.to_i
      next unless post_id

      expected_url = post_urls[post_id]

      # Orphan if: post deleted OR URL doesn't match current slug
      if expected_url.nil? || cs.source_url != expected_url
        puts "  Removing orphan ##{cs.id} (#{cs.source_url.to_s.split('/').last.to_s.truncate(40)})"

        # Delete in dependency order to avoid FK violations
        # (DB FKs don't cascade, so we must delete manually)
        #
        # FK constraints pointing to content_sources:
        #   - content_chunks.content_source_id
        #   - content_media.content_source_id
        #   - content_bundle_items.content_source_id
        #   - content_bundles.root_content_source_id
        #   - tweet_links.linked_content_id
        #   - tweet_links.tweet_id
        #   - x_posts.content_source_id
        #   - content_sources.parent_content_source_id
        #   - article_crawls.content_source_id
        #
        ActiveRecord::Base.transaction do
          # 1. Delete chunks (references content_source_id)
          ContentChunk.where(content_source_id: cs.id).delete_all

          # 2. Delete content_media (clear self-refs first)
          media_ids = ContentMedia.where(content_source_id: cs.id).pluck(:id)
          if media_ids.any?
            ContentMedia.where(id: media_ids).update_all(duplicate_of_id: nil, thumbnail_id: nil)
            ContentMedia.where(id: media_ids).delete_all
          end

          # 3. Delete content_bundle_items
          ContentBundleItem.where(content_source_id: cs.id).delete_all

          # 4. Delete tweet_links (both directions)
          TweetLink.where(linked_content_id: cs.id).delete_all
          TweetLink.where(tweet_id: cs.id).delete_all

          # 5. Nullify content_bundles.root_content_source_id
          ContentBundle.where(root_content_source_id: cs.id).update_all(root_content_source_id: nil)

          # 6. Nullify child content_sources.parent_content_source_id
          ContentSource.where(parent_content_source_id: cs.id).update_all(parent_content_source_id: nil)

          # 7. Nullify x_posts.content_source_id
          XPost.where(content_source_id: cs.id).update_all(content_source_id: nil)

          # 8. Delete article_crawls
          ArticleCrawl.where(content_source_id: cs.id).delete_all

          # 9. Finally delete the source
          cs.delete
        end
        orphans_removed += 1
      end
    end
    puts "  Removed #{orphans_removed} orphaned sources"

    # Step 2: Rebuild blog posts
    puts ""
    puts "Step 2: Rebuilding blog post chunks..."
    Post.published.find_each do |post|
      break if should_stop?
      print "\r  Processing post #{post.id}..."
      BlogPostRagService.sync_post(post)
    end
    puts "\n  Blog post chunks: #{ContentChunk.joins(:content_source).where(content_sources: { source_type: :blog_post }).count}"

    # Step 3: Rebuild ALL content with raw_content (not just "worthy")
    # This is the nuclear option - we chunk everything that has content
    puts ""
    puts "Step 3: Rebuilding ALL content chunks..."
    sources = ContentSource
      .where.not(source_type: :blog_post)  # Blog posts handled above
      .where.not(raw_content: [nil, ""])   # Must have content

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

    # Step 4: Index ContentMedia extracted_text
    puts ""
    puts "Step 4: Indexing ContentMedia text..."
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
      puts "Run 'rake rag:embed_missing' to fix missing embeddings."
    end
  end

  desc "Re-embed chunks with missing embeddings"
  task embed_missing: :environment do
    include GracefulShutdown

    missing = ContentChunk.where(embedding: nil)
    total = missing.count

    if total == 0
      puts "No chunks with missing embeddings."
      exit 0
    end

    puts "=== Embedding #{total} chunks with missing embeddings ==="
    puts ""

    processed = 0
    errors = 0

    missing.find_each do |chunk|
      break if should_stop?

      processed += 1
      print "\r  [#{processed}/#{total}] Embedding... "

      begin
        embedding = EmbeddingService.embed(chunk.chunk_text)
        if embedding
          chunk.update!(embedding: embedding)
        else
          errors += 1
          puts "\n    ERROR: Embedding returned nil for chunk #{chunk.id}"
        end
      rescue => e
        errors += 1
        puts "\n    ERROR: #{e.message}"
      end

      sleep 0.05  # Rate limit protection
    end

    puts "\n"
    puts "=== Complete ==="
    puts "  Embedded: #{processed - errors}"
    puts "  Errors: #{errors}"
    puts "  Remaining: #{ContentChunk.where(embedding: nil).count}"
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
