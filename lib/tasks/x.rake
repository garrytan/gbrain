namespace :x do
  # ============================================================
  # STAGE HELPERS - Shared implementation for x:debug and individual tasks
  # ============================================================
  #
  # NOTE: We considered extracting this to an XSyncService for testability,
  # but decided against it. The actual business logic lives in testable services
  # (ThreadIngestionService, PostGenerationService, VideoTranscriber, etc.).
  # These helpers are mostly orchestration + progress logging, which doesn't
  # benefit much from unit testing. The rake task is essentially a CLI runner.
  # ============================================================

  # Kill file support for graceful shutdown
  KILL_FILE = Rails.root.join("tmp", ".kill")
  KILL_FILE_X_DEBUG = Rails.root.join("tmp", ".kill.x_debug")

  def self.should_stop?
    KILL_FILE.exist? || KILL_FILE_X_DEBUG.exist?
  end

  def self.cleanup_kill_files
    KILL_FILE.delete if KILL_FILE.exist?
    KILL_FILE_X_DEBUG.delete if KILL_FILE_X_DEBUG.exist?
  end

  def self.check_stop!(log:, processed:, remaining:)
    return false unless should_stop?
    log.call ""
    log.call "=" * 50
    log.call "GRACEFUL SHUTDOWN - Kill file detected"
    log.call "  Processed: #{processed}"
    log.call "  Remaining: #{remaining}"
    log.call "=" * 50
    cleanup_kill_files
    true
  end

  # Stage 3: Ingest worthy + unclear tweets
  def self.run_ingest(account:, since_date:, until_date:, log:, inline_generate: false)
    to_ingest = XPost.should_ingest
      .where(content_bundle_id: nil)
      .where(x_account: account)
      .where("tweeted_at >= ?", since_date.beginning_of_day)
      .where("tweeted_at <= ?", until_date.end_of_day)
      .recent_first
    to_ingest_count = to_ingest.count

    if to_ingest_count == 0
      log.call "No tweets to ingest"
      return { ingested: 0 }
    end

    worthy_count = to_ingest.worthy.count
    unclear_count = to_ingest.unclear.count
    log.call "Ingesting #{to_ingest_count} tweets (#{worthy_count} worthy, #{unclear_count} unclear)..."
    log.call "(Downloads media, crawls URLs, creates bundles)"
    log.call ""

    service = ThreadIngestionService.new(account, verbose: true, logger: log)
    start_time = Time.current
    times = []
    inline_stats = { evaluated: 0, worthy: 0, not_worthy: 0, generated: 0, errors: 0 }

    to_ingest.find_each.with_index do |xpost, i|
      # Check for graceful shutdown
      break if check_stop!(log: log, processed: i, remaining: to_ingest_count - i)

      tweet_start = Time.current
      tweet_date = xpost.tweeted_at.strftime("%m/%d %H:%M")
      tweet_preview = xpost.text.gsub(/\s+/, " ").truncate(50)
      tweet_status = xpost.garrylist_worthy == true ? "" : " [unclear]"

      # Calculate ETA
      pct = ((i + 1).to_f / to_ingest_count * 100).round(1)
      if times.any?
        avg_time = times.sum / times.size
        remaining = (to_ingest_count - i - 1) * avg_time
        eta = "ETA: #{(remaining / 60).floor}m #{(remaining % 60).round}s"
      else
        eta = "ETA: calculating..."
      end

      log.call ""
      log.call "=" * 60
      log.call "[#{i + 1}/#{to_ingest_count}] (#{pct}%) #{eta} [XPost:#{xpost.id}]#{tweet_status}"
      log.call "  [#{tweet_date}] #{tweet_preview}"
      log.call "=" * 60

      begin
        source = service.ingest_tweet_with_context(xpost.raw_api_response)
        bundle = service.created_bundle

        # Use IDs to avoid class reloading issues in long-running processes
        xpost.update!(
          content_source_id: source&.id,
          content_bundle_id: bundle&.id,
          bundle_created_at: Time.current
        )

        elapsed = Time.current - tweet_start
        times << elapsed
        times.shift if times.size > 20

        log.call "  → Bundle: #{bundle&.id || 'none'} (#{elapsed.round(1)}s)"

        # Inline post generation
        if inline_generate && bundle && bundle.worthiness_evaluated_at.nil?
          begin
            inline_stats[:evaluated] += 1
            gen_start = Time.current
            is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!

            if is_worthy
              inline_stats[:worthy] += 1
              post = PostGenerationService.new(bundle).generate!
              inline_stats[:generated] += 1
              xpost.update!(post_id: post.id, post_generated_at: Time.current)
              gen_elapsed = Time.current - gen_start
              log.call "  → POST [#{post.id}]: #{post.title.truncate(40)} (#{gen_elapsed.round(1)}s)"
            else
              inline_stats[:not_worthy] += 1
              log.call "  → Skip: #{bundle.post_worthy_reasoning&.truncate(50)}"
            end
          rescue => e
            inline_stats[:errors] += 1
            log.call "  → POST ERROR: #{e.class}: #{e.message}"
          end
        end
      rescue => e
        log.call "  → ERROR: #{e.class}: #{e.message}"
        log.call "    #{e.backtrace.first(20).join("\n    ")}"
      end

      log.call ""
    end

    total_time = Time.current - start_time
    log.call "Ingest complete in #{(total_time / 60).floor}m #{(total_time % 60).round}s"

    if inline_generate
      log.call "Inline generation: #{inline_stats[:evaluated]} evaluated, #{inline_stats[:worthy]} worthy, #{inline_stats[:generated]} posts"
    end

    { ingested: to_ingest_count, inline_stats: inline_stats }
  end

  # Stage 3 (concurrent): Fan out to TweetIngestionJob per conversation
  def self.run_ingest_concurrent(account:, since_date:, until_date:, log:)
    to_ingest = XPost.should_ingest
      .where(content_bundle_id: nil)
      .where(x_account: account)
      .where("tweeted_at >= ?", since_date.beginning_of_day)
      .where("tweeted_at <= ?", until_date.end_of_day)
      .recent_first

    to_ingest_count = to_ingest.count

    if to_ingest_count == 0
      log.call "No tweets to ingest"
      return { queued: 0 }
    end

    log.call "#{to_ingest_count} tweets to ingest - grouping by conversation_id..."

    # Group by conversation_id
    conversations = to_ingest.group_by(&:conversation_id)
    no_conv = conversations.delete(nil) || []
    job_count = 0

    conversations.each do |conv_id, xposts|
      tweet_ids = xposts.map(&:tweet_id)
      TweetIngestionJob.perform_later(account.id, conv_id, tweet_ids)
      job_count += 1
      log.call "  Queued conversation #{conv_id}: #{tweet_ids.count} tweets"
    end

    # Each orphan tweet gets its own job
    no_conv.each do |xpost|
      TweetIngestionJob.perform_later(account.id, "single_#{xpost.tweet_id}", [xpost.tweet_id])
      job_count += 1
    end

    log.call ""
    log.call "Fan-out complete: #{job_count} jobs queued for #{to_ingest_count} tweets"
    log.call "Monitor with: bin/rails runner 'puts SolidQueue::Job.where(queue_name: :low).count'"

    { queued: job_count }
  end

  # Stage 3.5: Video transcription
  def self.run_transcribe(since_date:, until_date:, log:)
    videos = ContentMedia.needs_transcript
      .joins(:content_source)
      .where("content_sources.published_at >= ?", since_date.beginning_of_day)
      .where("content_sources.published_at <= ?", until_date.end_of_day)

    video_count = videos.count

    if video_count == 0
      log.call "No videos to transcribe"
      return { processed: 0, skipped: 0, errors: 0 }
    end

    estimate = VideoTranscriber.estimate_cost(videos)
    log.call "Found #{video_count} videos (~#{estimate[:total_minutes]} min, est. $#{estimate[:estimated_cost]})"
    log.call "Transcribing..."
    log.call ""

    transcriber = VideoTranscriber.new(verbose: true)
    transcriber.transcribe_batch(videos)
  end

  # Stage 4: Generate posts from bundles
  def self.run_generate(since_date:, until_date:, log:)
    bundles = ContentBundle
      .joins(:root_content_source)
      .where("content_sources.metadata->>'author_username' = ?", "garrytan")
      .where("content_sources.published_at >= ?", since_date.beginning_of_day)
      .where("content_sources.published_at <= ?", until_date.end_of_day)
      .where(worthiness_evaluated_at: nil)
      .order(created_at: :desc)

    generate_posts_from_bundles(bundles: bundles, stage_name: "Stage 4", log: log)
  end

  # Helper: Generate posts from unevaluated bundles
  # Used by both Stage 2.9 (catchup before ingestion) and Stage 4 (batch after ingestion)
  def self.generate_posts_from_bundles(bundles:, stage_name:, log:, verbose: false)
    bundle_count = bundles.count

    if bundle_count == 0
      log.call "No bundles to evaluate"
      return { created: 0, not_worthy: 0, errors: 0 }
    end

    log.call "Evaluating #{bundle_count} bundles..."
    log.call ""

    stats = { created: 0, not_worthy: 0, errors: 0 }
    start_time = Time.current
    times = []

    bundles.find_each.with_index do |bundle, i|
      # Check for graceful shutdown
      break if check_stop!(log: log, processed: i, remaining: bundle_count - i)

      bundle_start = Time.current
      root = bundle.root_content_source
      author = root&.metadata&.dig("author_username") || "?"
      preview = root&.raw_content&.gsub(/\s+/, " ")&.truncate(60) || "?"

      # Calculate ETA
      pct = ((i + 1).to_f / bundle_count * 100).round(1)
      if times.any?
        avg_time = times.sum / times.size
        remaining = (bundle_count - i - 1) * avg_time
        eta = "#{(remaining / 60).floor}m #{(remaining % 60).round}s"
      else
        eta = "..."
      end

      log.call ""
      log.call "[#{i + 1}/#{bundle_count}] (#{pct}%) ETA: #{eta} [ContentBundle:#{bundle.id}] @#{author}"
      log.call "  \"#{preview}\""

      begin
        # Check if already evaluated
        already_evaluated = bundle.worthiness_evaluated_at.present?
        is_worthy = bundle.post_worthy

        if already_evaluated && is_worthy
          # Already evaluated as worthy but no post - skip to generation
          log.call "  (already evaluated as worthy, generating post)" if verbose
        elsif already_evaluated && !is_worthy
          # Already evaluated as not worthy - shouldn't be in this list but skip
          stats[:not_worthy] += 1
          log.call "  ✗ Already evaluated as not worthy, skipping"
          next
        else
          # Step 1: Evaluate worthiness (Haiku LLM call)
          log.call "  ... evaluating worthiness (Haiku)" if verbose
          eval_start = Time.current
          is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
          log.call "  ... evaluated in #{(Time.current - eval_start).round(1)}s → #{is_worthy ? 'worthy' : 'not worthy'}" if verbose
        end

        elapsed = Time.current - bundle_start
        times << elapsed
        times.shift if times.size > 10  # Rolling average of last 10

        if is_worthy
          # Step 2: Generate post (Opus LLM call - slower)
          log.call "  ... generating post (Opus)" if verbose
          gen_start = Time.current
          post = PostGenerationService.new(bundle).generate!
          log.call "  ... generated in #{(Time.current - gen_start).round(1)}s" if verbose
          stats[:created] += 1

          XPost.where(content_bundle_id: bundle.id).update_all(
            post_id: post.id, post_generated_at: Time.current
          )

          log.call "  ✓ DRAFT [Post:#{post.id}] #{post.title.truncate(50)} (#{elapsed.round(1)}s)"
          log.call "  → /admin/posts/#{post.id}/edit"
        else
          stats[:not_worthy] += 1
          reason = bundle.post_worthy_reasoning&.truncate(80) || "no reason"
          log.call "  ✗ Not worthy: #{reason} (#{elapsed.round(1)}s)"
        end
      rescue => e
        stats[:errors] += 1
        log.call "  ⚠ ERROR: #{e.class}: #{e.message}"
        e.backtrace.first(3).each { |line| log.call "    #{line}" }
      end
    end

    log.call ""
    log.call "=" * 60
    total_time = Time.current - start_time
    log.call "#{stage_name} complete in #{(total_time / 60).floor}m #{(total_time % 60).round}s"
    log.call "  ✓ #{stats[:created]} drafts created"
    log.call "  ✗ #{stats[:not_worthy]} not worthy"
    log.call "  ⚠ #{stats[:errors]} errors" if stats[:errors] > 0

    stats
  end

  # ============================================================
  # DEBUG TASK - Full verbose pipeline for manual runs
  #
  # Parameters:
  #   since_date  - Date to fetch tweets from (default: 2026-01-01)
  #   until_date  - Date to fetch tweets until (default: today)
  #
  # Environment variables:
  #   skip_fetch=true       - Skip stages 1-2 (API fetch + classification)
  #   full_reingest=true    - DELETE and re-create all stage 3 data (soft deletes media)
  #                           Only affects tweets >= since_date (preserves archive)
  #   skip_transcribe=true  - Skip stage 3.5 (video transcription)
  #   inline_generate=true  - Generate posts inline after each bundle (skips Stage 4)
  #   sequential=true       - Run Stage 3 sequentially with full logging (default is concurrent)
  #   regen_drafts=true     - After pipeline, reingest+regenerate ALL existing draft posts
  #
  # Examples:
  #   bin/rails "x:debug[2026-01-01]"                           # Full pipeline Jan 1 to today
  #   bin/rails "x:debug[2026-01-01,2026-01-15]"               # Jan 1-15 only
  #   skip_fetch=true bin/rails "x:debug[2026-01-01]"          # Skip API, run stages 3-4
  #   full_reingest=true bin/rails "x:debug[2026-01-01]"       # Delete & re-ingest from date
  #   skip_transcribe=true bin/rails "x:debug[2026-01-01]"     # Skip video transcription
  #   inline_generate=true bin/rails "x:debug[2026-01-01]"     # Generate posts immediately
  #   sequential=true bin/rails "x:debug[2026-01-01]"          # Sequential ingestion with full logging
  #   regen_drafts=true bin/rails "x:debug[2026-01-01]"        # Reingest+regenerate all drafts after pipeline
  # ============================================================

  desc "DEBUG: Full pipeline with verbose logging"
  task :debug, [:since_date, :until_date] => :environment do |_task, args|
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
    until_date = args[:until_date] ? Date.parse(args[:until_date]) : Date.current
    skip_fetch = ENV["skip_fetch"] == "true" || ENV["SKIP_FETCH"] == "true"
    full_reingest = ENV["full_reingest"] == "true" || ENV["FULL_REINGEST"] == "true"
    skip_transcribe = ENV["skip_transcribe"] == "true" || ENV["SKIP_TRANSCRIBE"] == "true"
    inline_generate = ENV["inline_generate"] == "true" || ENV["INLINE_GENERATE"] == "true"
    sequential = ENV["sequential"] == "true" || ENV["SEQUENTIAL"] == "true"
    regen_drafts = ENV["regen_drafts"] == "true" || ENV["REGEN_DRAFTS"] == "true"
    concurrent = !sequential
    account = XAccount.find_by!(username: "garrytan")

    # Log ALL output (including service puts) to file AND stdout
    log_file = Rails.root.join("log", "x_debug.log")
    file = File.open(log_file, "w")
    file.sync = true

    # Tee: write to both original stdout/stderr and file
    original_stdout = $stdout
    original_stderr = $stderr

    # Tee stdout to both terminal and file
    tee_class = Class.new do
      def initialize(file, original)
        @file = file
        @original = original
      end
      def write(str)
        @file.write(str)
        @original.write(str)
      end
      def puts(*args)
        args.each { |a| write("#{a}\n") }
      end
      def print(*args)
        args.each { |a| write(a.to_s) }
      end
      def printf(format, *args)
        write(format % args)
      end
      def flush
        @file.flush
        @original.flush
      end
      def tty?
        @original.respond_to?(:tty?) && @original.tty?
      end
    end

    # Stderr goes to file only (silently) - keeps terminal clean
    # We capture it for debugging but don't prefix or echo
    stderr_sink = Class.new do
      def initialize(file)
        @file = file
      end
      def write(str)
        @file.write(str) unless str.strip.empty?  # Skip empty lines
      end
      def puts(*args)
        args.each { |a| @file.puts(a) unless a.to_s.strip.empty? }
      end
      def print(*args)
        args.each { |a| @file.print(a) unless a.to_s.strip.empty? }
      end
      def printf(format, *args)
        @file.printf(format, *args)
      end
      def flush
        @file.flush
      end
      def tty?
        false
      end
    end

    $stdout = tee_class.new(file, original_stdout)
    $stderr = stderr_sink.new(file)

    at_exit { $stdout = original_stdout; $stderr = original_stderr; file.close }

    log = ->(msg) {
      puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"
    }

    log.call "Log file: #{log_file}"

    begin  # Top-level error handling
    log.call "=" * 70
    log.call "DEBUG PIPELINE: @garrytan"
    log.call "Date range: #{since_date} → #{until_date}"
    log.call "Skip fetch: #{skip_fetch}"
    log.call "Full reingest: #{full_reingest}"
    log.call "Skip transcribe: #{skip_transcribe}"
    log.call "Inline generate: #{inline_generate}"
    log.call "Regen drafts: #{regen_drafts}"
    log.call "Mode: #{concurrent ? 'concurrent (default)' : 'sequential'}"
    log.call "Processing: NEWEST FIRST"
    log.call ""
    log.call "To stop gracefully: touch tmp/.kill or tmp/.kill.x_debug"
    log.call "=" * 70

    # ============================================================
    # FULL REINGEST: Delete processed data and start fresh
    # Only affects tweets >= since_date (preserves archive)
    # ============================================================
    if full_reingest
      log.call ""
      log.call "FULL REINGEST MODE: Deleting processed data since #{since_date}..."
      log.call "-" * 50
      log.call "⚠️  This will soft-delete ContentMedia and hard-delete ContentSources/Bundles"
      log.call ""

      # Find worthy XPosts in date range
      worthy_xposts = XPost.worthy
        .where(x_account: account)
        .where("tweeted_at >= ?", since_date.beginning_of_day)

      log.call "Found #{worthy_xposts.count} worthy tweets since #{since_date}"

      # Collect IDs before clearing references
      source_ids = worthy_xposts.where.not(content_source_id: nil).pluck(:content_source_id).uniq
      bundle_ids = worthy_xposts.where.not(content_bundle_id: nil).pluck(:content_bundle_id).uniq

      log.call "  ContentSources to delete: #{source_ids.count}"
      log.call "  ContentBundles to delete: #{bundle_ids.count}"

      # 1. Clear XPost references first (so foreign keys don't block deletes)
      log.call "Clearing XPost references..."
      worthy_xposts.update_all(
        content_bundle_id: nil,
        content_source_id: nil,
        bundle_created_at: nil,
        post_id: nil,
        post_generated_at: nil
      )

      # 2. Soft-delete ContentMedia (preserves records, S3 files, checksums)
      if source_ids.any?
        media_count = ContentMedia.where(content_source_id: source_ids).count
        log.call "Soft-deleting #{media_count} ContentMedia records..."
        ContentMedia.where(content_source_id: source_ids).update_all(deleted_at: Time.current)
      end

      # 3. Delete ContentBundleItems
      if bundle_ids.any?
        items_count = ContentBundleItem.where(content_bundle_id: bundle_ids).count
        log.call "Deleting #{items_count} ContentBundleItems..."
        ContentBundleItem.where(content_bundle_id: bundle_ids).delete_all
      end

      # 4. Delete ContentChunks (embeddings)
      if source_ids.any?
        chunks_count = ContentChunk.where(content_source_id: source_ids).count
        log.call "Deleting #{chunks_count} ContentChunks..."
        ContentChunk.where(content_source_id: source_ids).delete_all
      end

      # 5. Delete Posts linked to these bundles
      if bundle_ids.any?
        posts_count = Post.where(content_bundle_id: bundle_ids).count
        if posts_count > 0
          log.call "Deleting #{posts_count} Posts linked to these bundles..."
          Post.where(content_bundle_id: bundle_ids).delete_all
        end

        # 6. Delete ContentBundles
        log.call "Deleting #{bundle_ids.count} ContentBundles..."
        ContentBundle.where(id: bundle_ids).delete_all
      end

      # 7. Delete ContentSources
      if source_ids.any?
        log.call "Deleting #{source_ids.count} ContentSources..."
        ContentSource.where(id: source_ids).delete_all
      end

      log.call ""
      log.call "✓ Cleanup complete. Ready to re-ingest #{worthy_xposts.count} tweets."
    end

    unless skip_fetch
      # ============================================================
      # STAGE 1: Fetch tweets from X API and cache in x_posts
      # ============================================================
      log.call ""
      log.call "STAGE 1: FETCH TWEETS"
      log.call "-" * 50

      x_api = XApiService.new(logger: log)
      log.call "Fetching from X API (full archive search)..."

      # X API requires end_time to be at least 10 seconds in the past
      # Use 30 seconds buffer to be safe
      end_time = [until_date.end_of_day, Time.current - 30.seconds].min

      tweets = x_api.search_user_tweets(
        username: "garrytan",
        start_time: since_date.beginning_of_day,
        end_time: end_time,
        include_retweets: true
      )

      log.call "Found #{tweets.count} tweets from API"

      # Sort newest first
      tweets = tweets.sort_by { |t| Time.parse(t["created_at"]) rescue Time.at(0) }.reverse
      log.call "Sorted newest first"

      if tweets.any?
        newest = Time.parse(tweets.first["created_at"]).strftime("%Y-%m-%d %H:%M")
        oldest = Time.parse(tweets.last["created_at"]).strftime("%Y-%m-%d %H:%M")
        log.call "Date range: #{newest} → #{oldest}"
      end

      # Cache to XPost
      stats = { new: 0, cached: 0 }
      tweets.each_with_index do |tweet, i|
        tweet_id = tweet["id"]
        tweet_date = Time.parse(tweet["created_at"]).strftime("%m/%d %H:%M") rescue "?"
        tweet_preview = tweet["text"]&.gsub(/\s+/, " ")&.truncate(50) || ""

        if XPost.exists?(tweet_id: tweet_id)
          stats[:cached] += 1
          log.call "[#{i + 1}/#{tweets.count}] [#{tweet_date}] CACHED: #{tweet_preview}"
        else
          author = tweet.dig("author", "username") || "garrytan"
          XPost.create!(
            tweet_id: tweet_id,
            author_username: author,
            author_id: tweet["author_id"],
            text: x_api.full_text(tweet),
            tweeted_at: Time.parse(tweet["created_at"]),
            raw_api_response: tweet,
            conversation_id: tweet["conversation_id"],
            x_account: account
          )
          stats[:new] += 1
          log.call "[#{i + 1}/#{tweets.count}] [#{tweet_date}] NEW: #{tweet_preview}"
        end
      end

      log.call ""
      log.call "Stage 1 complete: #{stats[:new]} new, #{stats[:cached]} cached"

      # ============================================================
      # STAGE 2: Batch classify tweets (15 per LLM call)
      # ============================================================
      log.call ""
      log.call "STAGE 2: BATCH CLASSIFY"
      log.call "-" * 50

      pending = XPost.unclassified.recent_first  # Newest first
      pending_count = pending.count

      if pending_count == 0
        log.call "No tweets to classify"
      else
        log.call "Classifying #{pending_count} tweets into channels (15 per batch)..."
        log.call "Estimated batches: #{(pending_count / 15.0).ceil}"
        log.call ""

        classifier = XPostClassifierService.new(verbose: true)
        classify_stats = classifier.classify_pending

        log.call "Stage 2 complete: #{classify_stats[:worthy]} worthy, #{classify_stats[:unclear]} unclear, #{classify_stats[:not_worthy]} not worthy"
      end
    else
      log.call ""
      log.call "STAGE 1-2: SKIPPED (skip_fetch=true)"
      log.call "-" * 50
      log.call "Using #{XPost.worthy.where(x_account: account).count} already-classified worthy tweets"
    end

    # ============================================================
    # STAGE 2.9: Generate posts for existing unevaluated bundles (inline_generate only)
    # This runs BEFORE slow ingestion so we get posts out faster
    # ============================================================
    if inline_generate
      log.call ""
      log.call "STAGE 2.9: CATCHUP - GENERATE POSTS FOR EXISTING BUNDLES"
      log.call "-" * 50

      bundles = ContentBundle
        .joins(:root_content_source)
        .where("content_sources.metadata->>'author_username' = ?", "garrytan")
        .where("content_sources.published_at >= ?", since_date.beginning_of_day)
        .where("content_sources.published_at <= ?", until_date.end_of_day)
        .where(worthiness_evaluated_at: nil)
        .order(created_at: :desc)

      generate_posts_from_bundles(bundles: bundles, stage_name: "Stage 2.9", log: log)
    end

    # ============================================================
    # STAGE 3: Ingest worthy + unclear tweets (ThreadIngestionService)
    # ============================================================
    log.call ""
    log.call "STAGE 3: INGEST WORTHY + UNCLEAR TWEETS"
    log.call "-" * 50

    if concurrent
      log.call "CONCURRENT MODE: Fanning out to TweetIngestionJob per conversation"
      log.call ""
      run_ingest_concurrent(account: account, since_date: since_date, until_date: until_date, log: log)
    else
      run_ingest(account: account, since_date: since_date, until_date: until_date, log: log, inline_generate: inline_generate)
    end

    # ============================================================
    # STAGE 3.5: Video Transcription (Whisper API)
    # ============================================================
    if concurrent
      log.call ""
      log.call "STAGE 3.5: HANDLED BY WORKERS (transcription runs inside TweetIngestionJob)"
      log.call "-" * 50
    elsif skip_transcribe
      log.call ""
      log.call "STAGE 3.5: SKIPPED (skip_transcribe=true)"
      log.call "-" * 50
      log.call "#{ContentMedia.needs_transcript.count} videos pending transcription"
    else
      log.call ""
      log.call "STAGE 3.5: VIDEO TRANSCRIPTION"
      log.call "-" * 50

      stats = run_transcribe(since_date: since_date, until_date: until_date, log: log)
      log.call "Stage 3.5 complete: #{stats[:processed]} transcribed, #{stats[:skipped]} skipped, #{stats[:errors]} errors" if stats[:processed] > 0
    end

    # ============================================================
    # STAGE 4: Generate posts from bundles
    # (When inline_generate=true, this catches any bundles that weren't processed inline)
    # ============================================================
    if concurrent
      log.call ""
      log.call "STAGE 4: SKIPPED (concurrent mode - TweetIngestionJob queues EvaluatePostWorthinessJob automatically)"
      log.call "-" * 50
      log.call "Posts will be generated by workers as bundles complete."
      log.call "Run manually if needed: rake posts:backfill"
    else
      log.call ""
      log.call "STAGE 4: GENERATE POSTS#{inline_generate ? ' (catching up on remaining bundles)' : ''}"
      log.call "-" * 50

      run_generate(since_date: since_date, until_date: until_date, log: log)
    end

    # ============================================================
    # STAGE 5: Reingest + Regenerate ALL draft posts (optional)
    # ============================================================
    if regen_drafts
      log.call ""
      log.call "STAGE 5: REINGEST + REGENERATE ALL DRAFTS"
      log.call "-" * 50

      drafts = Post.drafts.where.not(content_bundle_id: nil).order(created_at: :desc)
      draft_count = drafts.count

      if draft_count == 0
        log.call "No draft posts to regenerate"
      elsif concurrent
        # Concurrent mode: fan out to PostReingestJob
        log.call "CONCURRENT MODE: Queueing #{draft_count} PostReingestJob(s)"
        log.call ""

        drafts.find_each do |post|
          PostReingestJob.perform_later(post.id)
          log.call "  Queued [Post:#{post.id}] #{post.title&.truncate(50) || 'Untitled'}"
        end

        log.call ""
        log.call "Stage 5 complete: #{draft_count} jobs queued"
        log.call "Monitor with: bin/rails runner 'puts SolidQueue::Job.where(class_name: \"PostReingestJob\").count'"
      else
        # Sequential mode: run inline
        log.call "Reingesting #{draft_count} draft posts (re-fetches URLs, regenerates content)..."
        log.call ""

        regen_stats = { success: 0, errors: 0 }
        start_time = Time.current
        times = []

        drafts.find_each.with_index do |post, i|
          # Check for graceful shutdown
          break if check_stop!(log: log, processed: i, remaining: draft_count - i)

          post_start = Time.current
          preview = post.title&.truncate(50) || "Untitled"

          # Calculate ETA
          pct = ((i + 1).to_f / draft_count * 100).round(1)
          if times.any?
            avg_time = times.sum / times.size
            remaining = (draft_count - i - 1) * avg_time
            eta = "ETA: #{(remaining / 60).floor}m #{(remaining % 60).round}s"
          else
            eta = "ETA: calculating..."
          end

          log.call "[#{i + 1}/#{draft_count}] (#{pct}%) #{eta} [Post:#{post.id}]"
          log.call "  #{preview}"

          begin
            result = post.reingest!(verbose: true)
            elapsed = Time.current - post_start
            times << elapsed
            times.shift if times.size > 10

            if result[:success]
              regen_stats[:success] += 1
              new_title = result[:post].title&.truncate(40) || "Untitled"
              log.call "  ✓ Regenerated: #{new_title} (#{elapsed.round(1)}s)"
            else
              regen_stats[:errors] += 1
              log.call "  ⚠ Failed: #{result[:error]} (#{elapsed.round(1)}s)"
            end
          rescue => e
            regen_stats[:errors] += 1
            log.call "  ⚠ ERROR: #{e.class}: #{e.message}"
            e.backtrace.first(3).each { |line| log.call "    #{line}" }
          end
        end

        log.call ""
        log.call "Stage 5 complete: #{regen_stats[:success]} regenerated, #{regen_stats[:errors]} errors"
      end
    end

    # ============================================================
    # SUMMARY
    # ============================================================
    log.call ""
    log.call "=" * 70
    log.call "PIPELINE COMPLETE"
    log.call "=" * 70
    log.call ""
    log.call "XPost stats:"
    log.call "  Total: #{XPost.count}"
    log.call "  Eligible: #{XPost.eligible.count}"
    log.call "  Worthy: #{XPost.worthy.count}"
    log.call "  Unclear: #{XPost.unclear.count}"
    log.call "  Should ingest: #{XPost.should_ingest.count}"
    log.call "  With bundles: #{XPost.where.not(content_bundle_id: nil).count}"
    log.call "  With posts: #{XPost.where.not(post_id: nil).count}"
    log.call ""
    log.call "Draft posts pending review: #{Post.where(status: 'pending_review').count}"
    log.call ""
    log.call "Done. Log saved to: #{log_file}"

    rescue => e
      Sentry.capture_exception(e)
      log.call ""
      log.call "!" * 70
      log.call "FATAL ERROR: #{e.class}: #{e.message}"
      log.call "!" * 70
      log.call ""
      log.call "Backtrace:"
      e.backtrace.first(20).each { |line| log.call "  #{line}" }
      log.call ""
      log.call "Task aborted. Check log at: #{log_file}"
      raise  # Re-raise so exit code is non-zero
    end
  end

  # ============================================================
  # CRON TASK - Hourly job for production
  # ============================================================

  desc "CRON: Trigger XIngestionJob synchronously (for manual testing)"
  task cron: :environment do
    # Just triggers the actual job - for backfill use x:debug instead
    account = XAccount.find_by!(username: "garrytan")
    puts "Running XIngestionJob for @#{account.username}..."
    XIngestionJob.perform_now(account.id, verbose: true)
    puts "Done. Drafts pending: #{Post.where(status: 'pending_review').count}"
  end

  # ============================================================
  # UTILITY TASKS
  # ============================================================

  desc "Show XPost statistics"
  task stats: :environment do
    puts "XPosts: #{XPost.count} total"
    puts "  Eligible: #{XPost.eligible.count}"
    puts "  Classified: #{XPost.classified.count}"
    puts "    Worthy: #{XPost.worthy.count}"
    puts "    Unclear: #{XPost.unclear.count}"
    puts "    Not worthy: #{XPost.not_worthy.count}"
    puts "  Should ingest: #{XPost.should_ingest.count}"
    puts "  Unclassified: #{XPost.unclassified.count}"
    puts "  With bundles: #{XPost.where.not(content_bundle_id: nil).count}"
    puts "  With posts: #{XPost.where.not(post_id: nil).count}"
    puts ""
    puts "Draft posts pending: #{Post.where(status: 'pending_review').count}"
  end

  desc "Re-classify all tweets"
  task reclassify: :environment do
    count = XPost.eligible.update_all(
      classified_at: nil, garrylist_worthy: nil,
      classification_category: nil, classification_reasoning: nil
    )
    puts "Cleared #{count} classifications"
    Rake::Task["x:debug"].invoke
  end

  desc "Fetch only (no classify/ingest)"
  task :fetch, [:since_date] => :environment do |_task, args|
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
    account = XAccount.find_by!(username: "garrytan")
    stats = XPostFetchService.new(account).fetch(since_date: since_date)
    puts "Fetched: #{stats[:new]} new, #{stats[:cached]} cached"
  end

  desc "Classify only"
  task classify: :environment do
    XPostClassifierService.new(verbose: true).classify_pending
  end

  desc "Ingest only (Stage 3)"
  task :ingest, [:since_date, :until_date] => :environment do |_task, args|
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
    until_date = args[:until_date] ? Date.parse(args[:until_date]) : Date.current
    account = XAccount.find_by!(username: "garrytan")
    inline_generate = ENV["inline_generate"] == "true" || ENV["INLINE_GENERATE"] == "true"

    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"; $stdout.flush }

    log.call "STAGE 3: INGEST"
    log.call "Date range: #{since_date} → #{until_date}"

    run_ingest(account: account, since_date: since_date, until_date: until_date, log: log, inline_generate: inline_generate)
  end

  desc "Generate posts only (Stage 4)"
  task :generate, [:since_date, :until_date] => :environment do |_task, args|
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
    until_date = args[:until_date] ? Date.parse(args[:until_date]) : Date.current

    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"; $stdout.flush }

    log.call "STAGE 4: GENERATE POSTS"
    log.call "Date range: #{since_date} → #{until_date}"

    run_generate(since_date: since_date, until_date: until_date, log: log)
  end

  desc "Transcribe videos only (Stage 3.5)"
  task :transcribe, [:since_date, :until_date] => :environment do |_task, args|
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
    until_date = args[:until_date] ? Date.parse(args[:until_date]) : Date.current

    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"; $stdout.flush }

    log.call "STAGE 3.5: VIDEO TRANSCRIPTION"
    log.call "Date range: #{since_date} → #{until_date}"

    stats = run_transcribe(since_date: since_date, until_date: until_date, log: log)
    log.call "Done: #{stats[:processed]} transcribed, #{stats[:skipped]} skipped, #{stats[:errors]} errors" if stats[:processed] > 0
  end

  desc "List X accounts"
  task list: :environment do
    XAccount.order(:username).each do |acc|
      status = acc.active? ? "✓" : "○"
      garry = acc.is_garry? ? " ⭐" : ""
      puts "#{status} @#{acc.username}#{garry} (synced: #{acc.last_synced_at&.strftime('%Y-%m-%d') || 'never'})"
    end
  end

  desc "Show stats for unevaluated bundles. Usage: x:evaluate_stats[2026-01-30] or x:evaluate_stats[2026-01-01,2026-01-30]"
  task :evaluate_stats, [:since_date, :until_date] => :environment do |_task, args|
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : nil
    until_date = args[:until_date] ? Date.parse(args[:until_date]) : nil

    bundles = ContentBundle.where(worthiness_evaluated_at: nil)

    if since_date && until_date
      puts "Unevaluated bundles from #{since_date} to #{until_date}:"
      bundles = bundles.where(created_at: since_date.beginning_of_day..until_date.end_of_day)
    elsif since_date
      puts "Unevaluated bundles on #{since_date}:"
      bundles = bundles.where(created_at: since_date.beginning_of_day..since_date.end_of_day)
    else
      puts "All unevaluated bundles:"
    end

    total = bundles.count
    puts "  Total: #{total}"
    puts ""

    if total == 0
      puts "Nothing to evaluate!"
      next
    end

    # Group by root author
    by_author = bundles.includes(:root_content_source).group_by { |b| b.root_content_source&.metadata&.dig("author_username") || "unknown" }
    puts "By root author:"
    by_author.sort_by { |_, v| -v.size }.each do |author, author_bundles|
      puts "  @#{author}: #{author_bundles.size}"
    end
    puts ""

    # Group by bundle type
    by_type = bundles.group(:bundle_type).count
    puts "By bundle type:"
    by_type.sort_by { |_, v| -v }.each do |type, count|
      puts "  #{type}: #{count}"
    end
    puts ""

    # Group by date
    by_date = bundles.group("DATE(created_at)").count
    puts "By date:"
    by_date.sort_by { |d, _| d }.reverse.first(10).each do |date, count|
      puts "  #{date}: #{count}"
    end
    puts "  ..." if by_date.size > 10
    puts ""

    # Sample of bundles
    puts "Sample bundles (newest 10):"
    bundles.order(created_at: :desc).limit(10).each do |bundle|
      root = bundle.root_content_source
      author = root&.metadata&.dig("author_username") || "?"
      preview = root&.raw_content&.gsub(/\s+/, " ")&.truncate(50) || "?"
      puts "  ##{bundle.id} [#{bundle.bundle_type}] @#{author}: #{preview}"
    end
  end

  desc "Evaluate ALL unevaluated bundles (reposts, quotes, etc) and generate posts. Usage: x:evaluate_all[2026-01-30] or x:evaluate_all[2026-01-01,2026-01-30]"
  task :evaluate_all, [:since_date, :until_date] => :environment do |_task, args|
    include GracefulShutdown
    define_method(:kill_file_name) { "evaluate_all" }

    since_date = args[:since_date] ? Date.parse(args[:since_date]) : nil
    until_date = args[:until_date] ? Date.parse(args[:until_date]) : nil
    verbose = ENV["verbose"] == "true" || ENV["VERBOSE"] == "true"

    # Log ALL output to file AND stdout
    log_file = Rails.root.join("log", "x_evaluate_all.log")
    file = File.open(log_file, "w")
    file.sync = true

    # Tee: write to both original stdout/stderr and file
    original_stdout = $stdout
    original_stderr = $stderr

    tee_class = Class.new do
      def initialize(file, original)
        @file = file
        @original = original
      end
      def write(str)
        @file.write(str)
        @original.write(str)
      end
      def puts(*args)
        args.each { |a| write("#{a}\n") }
      end
      def print(*args)
        args.each { |a| write(a.to_s) }
      end
      def printf(format, *args)
        write(format % args)
      end
      def flush
        @file.flush
        @original.flush
      end
      def tty?
        @original.respond_to?(:tty?) && @original.tty?
      end
    end

    # Stderr goes to file only (silently) - keeps terminal clean
    stderr_sink = Class.new do
      def initialize(file)
        @file = file
      end
      def write(str)
        @file.write(str) unless str.strip.empty?
      end
      def puts(*args)
        args.each { |a| @file.puts(a) unless a.to_s.strip.empty? }
      end
      def print(*args)
        args.each { |a| @file.print(a) unless a.to_s.strip.empty? }
      end
      def printf(format, *args)
        @file.printf(format, *args)
      end
      def flush
        @file.flush
      end
      def tty?
        false
      end
    end

    $stdout = tee_class.new(file, original_stdout)
    $stderr = stderr_sink.new(file)

    at_exit { $stdout = original_stdout; $stderr = original_stderr; file.close }

    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

    begin
      log.call "Log file: #{log_file}"
      log.call "Verbose mode: ON (showing LLM call timings)" if verbose

      # Get bundles that need processing:
      # 1. Never evaluated (worthiness_evaluated_at IS NULL)
      # 2. OR evaluated as worthy but no post created yet (interrupted during generation)
      unevaluated = ContentBundle.where(worthiness_evaluated_at: nil)
      worthy_without_post = ContentBundle
        .where(post_worthy: true)
        .left_joins(:post)
        .where(posts: { id: nil })

      bundles = ContentBundle.where(id: unevaluated.select(:id))
        .or(ContentBundle.where(id: worthy_without_post.select(:id)))

      # Apply date filters if provided
      if since_date && until_date
        log.call "Processing bundles from #{since_date} to #{until_date} (newest first)"
        bundles = bundles.where(created_at: since_date.beginning_of_day..until_date.end_of_day)
      elsif since_date
        log.call "Processing bundles on #{since_date} (newest first)"
        bundles = bundles.where(created_at: since_date.beginning_of_day..since_date.end_of_day)
      else
        log.call "Processing ALL pending bundles (newest first)"
      end

      bundles = bundles.order(created_at: :desc)

      log.call kill_file_instructions

      generate_posts_from_bundles(bundles: bundles, stage_name: "Evaluate All", log: log, verbose: verbose)

      cleanup_kill_file
    rescue => e
      log.call "FATAL ERROR: #{e.class}: #{e.message}"
      e.backtrace.first(10).each { |line| log.call "  #{line}" }
      raise
    end
  end

  desc "Re-evaluate worthiness for bundles before DATE (no post generation)"
  task :reeval_worthiness, [:before_date] => :environment do |_task, args|
    before_date = args[:before_date] ? Date.parse(args[:before_date]) : Date.new(2026, 1, 1)

    log_file = Rails.root.join("log", "x_reeval_worthiness.log")
    file = File.open(log_file, "w")
    file.sync = true

    original_stdout = $stdout
    $stdout = Class.new do
      def initialize(file, original)
        @file = file
        @original = original
      end
      def write(str)
        @file.write(str)
        @original.write(str)
      end
      def flush
        @file.flush
        @original.flush
      end
    end.new(file, original_stdout)

    at_exit { $stdout = original_stdout; file.close }

    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

    log.call "Log file: #{log_file}"
    log.call "Re-evaluating bundles before #{before_date} (worthiness only, no posts)"

    begin
    bundles = ContentBundle
      .joins(:root_content_source)
      .where("content_sources.published_at < ?", before_date.beginning_of_day)
      .where(worthiness_evaluated_at: nil)

    total = bundles.count
    log.call "Found #{total} bundles to evaluate"

    stats = { worthy: 0, not_worthy: 0, errors: 0 }
    start_time = Time.current

    bundles.find_each.with_index do |bundle, i|
      root = bundle.root_content_source
      preview = root&.raw_content&.gsub(/\s+/, " ")&.truncate(50) || "?"

      elapsed = Time.current - start_time
      rate = i > 0 ? (elapsed / i) : 4
      eta = ((total - i) * rate / 60).round(1)

      log.call "[#{i+1}/#{total}] ETA: #{eta}m - #{preview}"

      begin
        result = PostWorthinessEvaluator.new(bundle).evaluate!
        if result
          stats[:worthy] += 1
          log.call "  → worthy"
        else
          stats[:not_worthy] += 1
          log.call "  → skip"
        end
      rescue => e
        stats[:errors] += 1
        log.call "  → ERROR: #{e.class}: #{e.message}"
        log.call "    #{e.backtrace.first(20).join("\n    ")}"
      end
    end

    log.call ""
    log.call "Done! Worthy: #{stats[:worthy]}, Not worthy: #{stats[:not_worthy]}, Errors: #{stats[:errors]}"

    rescue => e
      Sentry.capture_exception(e)
      log.call ""
      log.call "FATAL ERROR: #{e.class}: #{e.message}"
      log.call e.backtrace.first(20).join("\n")
      raise
    ensure
      file.close
    end
  end

  desc "Test X API"
  task test: :environment do
    user = XApiService.new.lookup_user("garrytan")
    puts "✓ API works: #{user['name']} (@#{user['username']})"
  end
end
