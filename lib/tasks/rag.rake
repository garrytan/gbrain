# frozen_string_literal: true

namespace :rag do
  # ============================================================
  # rag:sync - The ONE task for all RAG maintenance (IDEMPOTENT)
  #
  # Safe to run anytime. Queues work via BulkJob for throttling.
  #
  # Steps:
  #   1. Clean orphaned blog_post ContentSources
  #   2. Sync published blog posts to RAG
  #   3. Queue ChunkContentJob for worthy sources missing chunks
  #   4. Queue ChunkMediaJob for un-indexed media
  #   5. Remove chunks from non-worthy sources
  #   6. Remove orphaned chunks (no source)
  #   7. Verification
  #
  # Kill file: touch tmp/.kill.rag_sync
  # ============================================================
  desc "Sync RAG - the ONE task for all RAG maintenance (idempotent, safe to run anytime)"
  task sync: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log/rag_sync.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S.%L")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name; "rag_sync"; end

    begin
      sync_start = Time.current
      log.call "═" * 60
      log.call "▶ RAG SYNC"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.rag_sync"
      log.call "═" * 60

      # ── Step 1: Clean orphaned blog_post ContentSources ────────
      log.call ""
      log.call "▶ Step 1: Clean orphaned blog_post sources"
      log.call "─" * 60
      step_start = Time.current

      post_urls = Post.published.map { |p| [p.id, "https://garryslist.org/posts/#{p.slug}"] }.to_h
      blog_sources = ContentSource.where(source_type: :blog_post).to_a
      total_blog = blog_sources.size
      orphans_removed = 0

      log.call "  Checking #{total_blog} blog_post sources against #{post_urls.size} published posts"

      blog_sources.each_with_index do |cs, i|
        break if should_stop?

        post_id = cs.metadata["post_id"]&.to_i
        next unless post_id

        expected_url = post_urls[post_id]

        if expected_url.nil? || cs.source_url != expected_url
          slug = cs.source_url.to_s.split("/").last.to_s.truncate(40)
          log.call "  → [#{i + 1}/#{total_blog}] [ContentSource:#{cs.id}] orphan removed (#{slug})"
          delete_content_source_with_dependencies(cs, log)
          orphans_removed += 1
        end
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 1 complete: #{orphans_removed} orphans removed (#{duration}s)"

      # ── Step 2: Sync published blog posts ──────────────────────
      log.call ""
      log.call "▶ Step 2: Sync published blog posts"
      log.call "─" * 60
      step_start = Time.current

      post_results = BlogPostRagService.sync_all
      duration = (Time.current - step_start).round(1)
      log.call "  synced=#{post_results[:synced]} skipped=#{post_results[:skipped]} failed=#{post_results[:failed]}"
      log.call "✓ Step 2 complete (#{duration}s)"

      # ── Step 3: Queue ChunkContentJob for worthy sources ───────
      #
      #   ContentSourceJudge.sources_needing_chunks
      #     → worthy + has raw_content + no chunks yet
      #     → BulkJob → ChunkContentJob → ContentIngestionService.ingest
      #       (content_hash inside decides: skip or re-chunk)
      #
      log.call ""
      log.call "▶ Step 3: Queue ChunkContentJob for worthy sources"
      log.call "─" * 60
      step_start = Time.current

      sources_needing = ContentSourceJudge.sources_needing_chunks
      total = sources_needing.count
      log.call "  #{total} worthy sources need chunking"

      # RAG_DEBUG: Show SolidQueue state for BulkJob/ChunkContentJob
      if ENV["RAG_DEBUG"]
        bulk_jobs = SolidQueue::Job.where(class_name: "BulkJob").where("arguments LIKE ?", "%ChunkContentJob%")
        ready_count = bulk_jobs.joins(:ready_execution).count
        claimed_count = bulk_jobs.joins(:claimed_execution).count
        blocked_count = bulk_jobs.joins(:blocked_execution).count
        finished_count = bulk_jobs.where.not(finished_at: nil).count
        total_bulk = bulk_jobs.count
        log.call "  [RAG_DEBUG] BulkJob(ChunkContentJob) in SolidQueue: total=#{total_bulk} ready=#{ready_count} claimed=#{claimed_count} blocked=#{blocked_count} finished=#{finished_count}"
      end

      queued = 0
      skipped = 0
      debug_skipped_samples = []
      queue_start = Time.current
      sources_needing.find_each.with_index do |source, i|
        break if should_stop?

        # Skip if already queued (idempotent — safe to run twice)
        # BulkJob uses limits_concurrency → jobs land in blocked_execution, not ready
        already_queued = SolidQueue::Job
          .left_joins(:ready_execution, :claimed_execution, :blocked_execution)
          .where(class_name: "BulkJob")
          .where("arguments LIKE ?", "%ChunkContentJob%,#{source.id}]%")
          .where("solid_queue_ready_executions.id IS NOT NULL OR solid_queue_claimed_executions.id IS NOT NULL OR solid_queue_blocked_executions.id IS NOT NULL")
          .exists?

        if already_queued
          skipped += 1

          # RAG_DEBUG: Log details for first 5 skipped sources
          if ENV["RAG_DEBUG"] && debug_skipped_samples.size < 5
            matching_job = SolidQueue::Job
              .left_joins(:ready_execution, :claimed_execution, :blocked_execution)
              .where(class_name: "BulkJob")
              .where("arguments LIKE ?", "%ChunkContentJob%,#{source.id}]%")
              .where("solid_queue_ready_executions.id IS NOT NULL OR solid_queue_claimed_executions.id IS NOT NULL OR solid_queue_blocked_executions.id IS NOT NULL")
              .first
            if matching_job
              state = if matching_job.ready_execution.present?
                "ready"
              elsif matching_job.claimed_execution.present?
                "claimed"
              elsif matching_job.blocked_execution.present?
                "blocked"
              else
                "unknown"
              end
              debug_skipped_samples << { source_id: source.id, job_id: matching_job.id, state: state, created_at: matching_job.created_at }
            end
          end

          next
        end

        queued += 1

        if queued <= 10 || queued % 100 == 0 || (i + 1) == total
          elapsed = Time.current - queue_start
          rate = (i + 1) > 0 ? (elapsed / (i + 1)) : 0
          remaining = (total - i - 1) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = total > 0 ? (((i + 1).to_f / total) * 100).round(1) : 0

          log.call "  → [#{i + 1}/#{total}] (#{pct}%)#{eta} [ContentSource:#{source.id}] #{source.source_type} #{source_label(source)}"
        end

        BulkJob.perform_later("ChunkContentJob", "ContentSource", source.id)
      end

      # RAG_DEBUG: Log skipped sample details and summary
      if ENV["RAG_DEBUG"] && debug_skipped_samples.any?
        log.call "  [RAG_DEBUG] Sample 'already queued' sources:"
        debug_skipped_samples.each do |sample|
          log.call "    ContentSource:#{sample[:source_id]} → Job##{sample[:job_id]} state=#{sample[:state]} created=#{sample[:created_at]}"
        end
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 3 complete: #{queued} queued, #{skipped} already queued (#{duration}s)"

      # ── Step 4: Queue ChunkMediaJob for un-indexed media ───────
      #
      #   ContentMedia with extracted_text + worthy source + no chunks
      #     → BulkJob → ChunkMediaJob → ContentMediaIndexer.index_one
      #
      log.call ""
      log.call "▶ Step 4: Queue ChunkMediaJob for un-indexed media"
      log.call "─" * 60
      step_start = Time.current

      media_needing_chunks = ContentMedia
        .joins(:content_source)
        .where(content_sources: { garrylist_worthy: true })
        .where.not(extracted_text: [nil, ""])
        .where.not(content_source_id: nil)
        .left_joins(:content_chunks)
        .where(content_chunks: { id: nil })
        .distinct

      media_total = media_needing_chunks.count
      log.call "  #{media_total} media items need chunking"

      media_queued = 0
      media_skipped = 0
      queue_start = Time.current
      media_needing_chunks.find_each.with_index do |media, i|
        break if should_stop?

        # Skip if already queued (idempotent — safe to run twice)
        # BulkJob uses limits_concurrency → jobs land in blocked_execution, not ready
        already_queued = SolidQueue::Job
          .left_joins(:ready_execution, :claimed_execution, :blocked_execution)
          .where(class_name: "BulkJob")
          .where("arguments LIKE ?", "%ChunkMediaJob%,#{media.id}]%")
          .where("solid_queue_ready_executions.id IS NOT NULL OR solid_queue_claimed_executions.id IS NOT NULL OR solid_queue_blocked_executions.id IS NOT NULL")
          .exists?

        if already_queued
          media_skipped += 1
          next
        end

        media_queued += 1

        if media_queued <= 10 || media_queued % 100 == 0 || (i + 1) == media_total
          elapsed = Time.current - queue_start
          rate = (i + 1) > 0 ? (elapsed / (i + 1)) : 0
          remaining = (media_total - i - 1) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = media_total > 0 ? (((i + 1).to_f / media_total) * 100).round(1) : 0

          log.call "  → [#{i + 1}/#{media_total}] (#{pct}%)#{eta} [ContentMedia:#{media.id}] #{media.media_type} (source:#{media.content_source_id})"
        end

        BulkJob.perform_later("ChunkMediaJob", media.id)
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 4 complete: #{media_queued} queued, #{media_skipped} already queued (#{duration}s)"

      # ── Step 5: Remove chunks from non-worthy sources ──────────
      log.call ""
      log.call "▶ Step 5: Remove chunks from non-worthy sources"
      log.call "─" * 60
      step_start = Time.current

      orphaned_sources = ContentSourceJudge.sources_with_orphaned_chunks
      orphaned_count = orphaned_sources.count

      if orphaned_count > 0
        chunk_count = ContentChunk.where(content_source: orphaned_sources).count
        log.call "  Removing #{chunk_count} chunks from #{orphaned_count} non-worthy sources"

        orphaned_sources.find_each.with_index do |source, i|
          removed = ContentChunk.where(content_source_id: source.id).delete_all
          log.call "  → [#{i + 1}/#{orphaned_count}] [ContentSource:#{source.id}] #{source.source_type} #{source_label(source, 40)} — #{removed} chunks removed"
        end
        orphaned_sources.update_all(last_embedded_at: nil)
      else
        log.call "  No non-worthy chunks to remove"
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 5 complete (#{duration}s)"

      # ── Step 6: Remove orphaned chunks (no source) ─────────────
      log.call ""
      log.call "▶ Step 6: Remove orphaned chunks"
      log.call "─" * 60
      step_start = Time.current

      orphaned = ContentChunk.left_joins(:content_source).where(content_sources: { id: nil })
      count = orphaned.count
      if count > 0
        orphaned.delete_all
        log.call "  Removed #{count} orphaned chunks"
      else
        log.call "  No orphaned chunks"
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 6 complete (#{duration}s)"

      # ── Verification ───────────────────────────────────────────
      log.call ""
      log.call "▶ Verification"
      log.call "─" * 60
      verify_rag_state(log)

      total_duration = (Time.current - sync_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ RAG SYNC COMPLETE (#{total_duration}s)"
      log.call "  Sources: #{ContentSource.count}, Chunks: #{ContentChunk.count}"
      log.call "═" * 60

    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  # ============================================================
  # rag:stats - Show RAG statistics
  # ============================================================
  desc "Show RAG statistics"
  task stats: :environment do
    log_path = Rails.root.join("log/rag_stats.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S.%L")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      log.call "═" * 60
      log.call "▶ RAG STATISTICS"
      log.call "═" * 60

      log.call ""
      log.call "Content Sources:"
      ContentSource.source_types.keys.each do |type|
        count = ContentSource.where(source_type: type).count
        log.call "  #{type}: #{count}" if count > 0
      end
      log.call "  Total: #{ContentSource.count}"

      log.call ""
      log.call "Worthiness (ContentSource.garrylist_worthy):"
      log.call "  Worthy (true):  #{ContentSource.where(garrylist_worthy: true).count}"
      log.call "  Not worthy:     #{ContentSource.where(garrylist_worthy: false).count}"
      log.call "  Unset (nil):    #{ContentSource.where(garrylist_worthy: nil).count}"

      log.call ""
      log.call "XPost Classification:"
      log.call "  Political:      #{XPost.where(garrylist_worthy: true).count}"
      log.call "  Not political:  #{XPost.where(garrylist_worthy: false).count}"
      log.call "  Unclassified:   #{XPost.where(garrylist_worthy: nil).count}"

      log.call ""
      log.call "Content Bundles (post generation):"
      log.call "  Post-worthy:    #{ContentBundle.where(post_worthy: true).count}"
      log.call "  Not post-worthy:#{ContentBundle.where(post_worthy: false).count}"
      log.call "  Unevaluated:    #{ContentBundle.where(post_worthy: nil).count}"

      log.call ""
      log.call "Content Chunks: #{ContentChunk.count}"
      log.call "  By source type:"
      ContentChunk
        .joins(:content_source)
        .group("content_sources.source_type")
        .count
        .sort_by { |_, c| -c }
        .each do |type, count|
          log.call "    #{type}: #{count}"
        end

      log.call ""
      log.call "  ContentMedia chunks (from extracted_text):"
      media_chunks = ContentChunk.where.not(content_media_id: nil)
                      .joins("JOIN content_media ON content_chunks.content_media_id = content_media.id")
                      .group("content_media.media_type")
                      .count
      if media_chunks.any?
        media_chunks.sort_by { |_, c| -c }.each do |type, count|
          log.call "    #{type}: #{count}"
        end
      else
        log.call "    (none)"
      end

      log.call ""
      log.call "─" * 60
      verify_rag_state(log)

    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  # ============================================================
  # rag:verify - Check RAG consistency
  # ============================================================
  desc "Verify RAG chunk consistency"
  task verify: :environment do
    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}" }

    log.call "═" * 60
    log.call "▶ RAG VERIFICATION"
    log.call "═" * 60
    log.call ""
    verify_rag_state(log)
  end

  # ============================================================
  # rag:search - Search RAG content
  # ============================================================
  desc "Search RAG content"
  # Single-query search:  rails rag:search[housing]
  # Multi-interest search: rails "rag:search[housing,schools,crime]"
  # Scoped search:         scope=blog_post rails rag:search[housing]
  # Combined:              scope=article rails "rag:search[housing,CEQA]"
  task :search, [:query] => :environment do |_t, args|
    unless args[:query].present?
      puts "Usage: rails rag:search[query]"
      puts "  Multi-interest: rails \"rag:search[housing,schools,crime]\""
      puts "  Scoped:         scope=blog_post rails rag:search[housing]"
      exit 1
    end

    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}" }

    interests = args[:query].split(",").map(&:strip)
    scope_type = ENV["scope"]

    source_scope = if scope_type.present?
      ContentSource.where(source_type: scope_type)
    end

    log.call "═" * 60
    if interests.length > 1
      log.call "▶ RAG MULTI-INTEREST SEARCH: #{interests.inspect}"
      log.call "  Source scope: #{scope_type || 'all'}"
      log.call "═" * 60

      search_start = Time.current
      results = ContentRelevanceService.search(interests: interests, limit: 10, source_scope: source_scope)
      search_duration = ((Time.current - search_start) * 1000).round(0)

      log.call "  #{results.size} results via RRF merge (#{search_duration}ms)"
      log.call ""

      results.each_with_index do |chunk, i|
        source = chunk.content_source
        distance = chunk.respond_to?(:neighbor_distance) ? chunk.neighbor_distance&.round(4) : "?"
        log.call "─" * 60
        log.call "  #{i + 1}. [#{source.source_type}] #{source_label(source, 60)}"
        log.call "     [ContentSource:#{source.id}] distance=#{distance}"
        log.call "     #{chunk.chunk_text.to_s.truncate(150)}"
      end
    else
      log.call "▶ RAG SEARCH: #{interests.first}"
      log.call "  Source scope: #{scope_type || 'all'}"
      log.call "═" * 60

      search_start = Time.current
      results = ContentChunk.search(interests.first, limit: 5, source_scope: source_scope)
      search_duration = ((Time.current - search_start) * 1000).round(0)

      log.call "  #{results.size} results (#{search_duration}ms)"
      log.call ""

      results.each_with_index do |chunk, i|
        source = chunk.content_source
        distance = chunk.respond_to?(:neighbor_distance) ? chunk.neighbor_distance&.round(4) : "?"
        log.call "─" * 60
        log.call "  #{i + 1}. [#{source.source_type}] #{source_label(source, 60)}"
        log.call "     [ContentSource:#{source.id}] distance=#{distance}"
        log.call "     #{chunk.chunk_text.to_s.truncate(150)}"
      end
    end

    log.call ""
    log.call "═" * 60
  end

  # ── Helpers ──────────────────────────────────────────────────

  # For tweets, title is just "Tweet by @user" — show actual text instead
  def source_label(source, max = 50)
    if source.source_type == "tweet"
      text = source.raw_content.to_s.gsub(/\s+/, " ").strip
      text.present? ? text.truncate(max) : source.source_url.to_s.split("/").last(2).join("/")
    else
      source.title.to_s.truncate(max)
    end
  end

  def delete_content_source_with_dependencies(cs, log = nil)
    ActiveRecord::Base.transaction do
      chunks = ContentChunk.where(content_source_id: cs.id).delete_all
      log&.call "    deleted #{chunks} chunks" if chunks > 0

      media_ids = ContentMedia.where(content_source_id: cs.id).pluck(:id)
      if media_ids.any?
        ContentMedia.where(id: media_ids).update_all(duplicate_of_id: nil, thumbnail_id: nil)
        ContentMedia.where(id: media_ids).delete_all
        log&.call "    deleted #{media_ids.size} media" if log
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

  def verify_rag_state(log)
    issues = []

    needs_chunks = ContentSourceJudge.sources_needing_chunks.count
    issues << "#{needs_chunks} worthy sources missing chunks" if needs_chunks > 0
    log.call "  Worthy sources missing chunks: #{needs_chunks}"

    orphaned_sources = ContentSourceJudge.sources_with_orphaned_chunks.count
    issues << "#{orphaned_sources} non-worthy sources have chunks" if orphaned_sources > 0
    log.call "  Non-worthy sources with chunks: #{orphaned_sources}"

    orphaned_chunks = ContentChunk.left_joins(:content_source).where(content_sources: { id: nil }).count
    issues << "#{orphaned_chunks} orphaned chunks" if orphaned_chunks > 0
    log.call "  Orphaned chunks: #{orphaned_chunks}"

    media_missing = ContentMedia
      .joins(:content_source)
      .where(content_sources: { garrylist_worthy: true })
      .where.not(extracted_text: [nil, ""])
      .where.not(content_source_id: nil)
      .left_joins(:content_chunks)
      .where(content_chunks: { id: nil })
      .distinct
      .count
    issues << "#{media_missing} media items with text but no chunks" if media_missing > 0
    log.call "  Media missing chunks: #{media_missing}"

    log.call ""
    if issues.empty?
      log.call "  ✓ No issues found"
    else
      log.call "  ✗ Issues found:"
      issues.each { |i| log.call "    - #{i}" }
      log.call ""
      log.call "  Run 'rake rag:sync' to fix"
    end
  end
end
