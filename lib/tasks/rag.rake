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

    # Step 3: Queue ChunkContentJob for worthy sources via BulkJob
    #
    #   ContentSourceJudge.sources_needing_chunks
    #     → worthy + has raw_content + no chunks yet
    #     → BulkJob → ChunkContentJob → ContentIngestionService.ingest
    #       (content_hash inside decides: skip or re-chunk)
    #
    puts ""
    puts "Step 3: Queuing ChunkContentJob for worthy sources..."
    sources_needing = ContentSourceJudge.sources_needing_chunks
    total = sources_needing.count
    puts "  #{total} worthy sources need chunking..."

    queued = 0
    sources_needing.find_each do |source|
      break if should_stop?
      BulkJob.perform_later("ChunkContentJob", "ContentSource", source.id)
      queued += 1
    end
    puts "  Queued #{queued} ChunkContentJob via BulkJob"

    # Step 4: Queue ChunkMediaJob for un-indexed media via BulkJob
    #
    #   ContentMedia with extracted_text + worthy source + no chunks
    #     → BulkJob → ChunkMediaJob → ContentMediaIndexer.index_one
    #
    puts ""
    puts "Step 4: Queuing ChunkMediaJob for un-indexed media..."
    media_needing_chunks = ContentMedia
      .joins(:content_source)
      .where(content_sources: { garrylist_worthy: true })
      .where.not(extracted_text: [nil, ""])
      .where.not(content_source_id: nil)
      .left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .distinct

    media_total = media_needing_chunks.count
    puts "  #{media_total} media items need chunking..."

    media_queued = 0
    media_needing_chunks.find_each do |media|
      break if should_stop?
      BulkJob.perform_later("ChunkMediaJob", media.id)
      media_queued += 1
    end
    puts "  Queued #{media_queued} ChunkMediaJob via BulkJob"

    # Step 5: Remove chunks from non-worthy sources
    puts ""
    puts "Step 5: Removing chunks from non-worthy sources..."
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

    # Final verification
    puts ""
    puts "=== Verification ==="
    verify_rag_state

    puts ""
    puts "=== Sync Complete ==="
    puts "Total: #{ContentSource.count} sources, #{ContentChunk.count} chunks"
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

    # 1. Worthy sources missing chunks (uses fixed filter — includes tweets)
    needs_chunks = ContentSourceJudge.sources_needing_chunks.count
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

    # 4. Media with extracted_text but no chunks
    media_missing = ContentMedia
      .joins(:content_source)
      .where(content_sources: { garrylist_worthy: true })
      .where.not(extracted_text: [nil, ""])
      .where.not(content_source_id: nil)
      .left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .distinct
      .count
    if media_missing > 0
      issues << "#{media_missing} media items with text but no chunks"
    end
    puts "Media missing chunks: #{media_missing}"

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
