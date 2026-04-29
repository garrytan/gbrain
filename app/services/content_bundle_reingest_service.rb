# Re-ingests a ContentBundle's source content IN PLACE while preserving everything
#
# This service refreshes content WITHOUT deleting anything:
# 1. Keeps the same Bundle (same ID, same references)
# 2. Keeps the same Post and all its permaslugs
# 3. Re-fetches fresh data from X API for tweet sources
# 4. **Discovers missing content** (retweets, quotes, linked articles) and adds to bundle
# 5. Re-crawls articles via Firecrawl
# 6. Re-processes media (downloads, OCR)
# 7. Clears cached context so it regenerates
# 8. Regenerates the post content
#
# NO DELETION - this is pure refresh/update in place.
#
# Usage:
#   service = ContentBundleReingestService.new(post)
#   result = service.reingest!
#   result[:post]  # Same Post with refreshed content
#
class ContentBundleReingestService
  attr_reader :post, :bundle, :verbose

  LOG_FILE = Rails.root.join("log", "reingest.log")

  def initialize(post, verbose: false, logger: nil)
    @post = post
    @bundle = post.content_bundle
    @verbose = verbose
    setup_file_logger
  end

  def setup_file_logger
    @log_file = File.open(LOG_FILE, "a")
    @log_file.sync = true
    @log_file.puts "\n#{'=' * 60}"
    @log_file.puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] Starting reingest for Post ##{@post.id}"
    @log_file.puts "#{'=' * 60}"
  end

  # Full reingest in place - refreshes all sources, regenerates post
  #
  # Returns hash with :success, :post, :bundle, :error
  def reingest!
    unless @bundle
      clear_async_job_fields
      return { success: false, error: "Post has no content bundle" }
    end

    root_source = @bundle.root_content_source
    unless root_source&.source_type == "tweet"
      clear_async_job_fields
      return { success: false, error: "Bundle root is not a tweet" }
    end

    root_tweet_id = root_source.metadata&.dig("tweet_id")
    unless root_tweet_id
      clear_async_job_fields
      return { success: false, error: "Root source has no tweet_id" }
    end

    log "Reingesting bundle ##{@bundle.id} for post ##{@post.id} IN PLACE"
    log "  Root tweet: #{root_tweet_id}"

    # Mark post as reingesting
    @post.update!(generation_status: "reingesting", status: "draft")

    # Process any URLs found in revision instructions
    PostContentAdderService.new(@post, verbose: @verbose).process_pending!

    # Ensure bundle items exist (repair orphaned bundles)
    ensure_bundle_items_exist!

    # Discover and add missing content (retweets, quotes, linked articles)
    discovery_stats = discover_missing_content!

    # Refresh all content sources in the bundle
    refresh_stats = { tweets: 0, articles: 0, media: 0, errors: [] }

    @bundle.content_sources.each do |source|
      if source.source_type == "tweet"
        refresh_tweet_source!(source, refresh_stats)
      elsif source.article? || source.pdf?
        refresh_article_source!(source, refresh_stats)
      elsif source.youtube?
        refresh_youtube_source!(source, refresh_stats)
      end
      # uploaded_image sources are intentionally skipped (manually uploaded, nothing to refresh)
    end

    log "Refresh complete: #{refresh_stats[:tweets]} tweets, #{refresh_stats[:articles]} articles, #{refresh_stats[:media]} media"
    if discovery_stats[:added_tweets] > 0 || discovery_stats[:added_articles] > 0 || discovery_stats[:added_thread_items].to_i > 0
      log "Discovery: added #{discovery_stats[:added_tweets]} tweets, #{discovery_stats[:added_thread_items].to_i} thread items, #{discovery_stats[:added_articles]} articles"
    end
    all_errors = refresh_stats[:errors] + discovery_stats[:errors]
    if all_errors.any?
      log "  Errors: #{all_errors.join(', ')}"
    end

    # Clear bundle's cached context so it regenerates fresh
    @bundle.update!(
      formatted_context: nil,
      context_generated_at: nil
    )
    log "Cleared bundle context cache"

    # Regenerate post content
    log "Regenerating post content..."
    PostRegenerationService.new(@post).regenerate!

    log "Reingest complete for post ##{@post.id}"
    close_log
    { success: true, post: @post, bundle: @bundle }
  rescue => e
    log "Error during reingest: #{e.message}"
    log e.backtrace.first(10).join("\n")
    Sentry.capture_exception(e, extra: { post_id: @post&.id, bundle_id: @bundle&.id })
    @post.update!(generation_status: "failed") if @post.persisted?
    clear_async_job_fields
    close_log
    { success: false, error: e.message }
  end

  private

  def refresh_tweet_source!(source, stats)
    tweet_id = source.metadata&.dig("tweet_id")
    unless tweet_id
      stats[:errors] << "Source ##{source.id} has no tweet_id"
      return
    end

    log "  Refreshing tweet #{tweet_id}..."

    # Fetch fresh data from X API
    x_api = XApiService.new
    fresh_data = x_api.fetch_tweet(tweet_id)

    unless fresh_data
      stats[:errors] << "Failed to fetch tweet #{tweet_id}"
      return
    end

    # Update the content source with fresh data
    author_username = fresh_data.dig("author", "username") || source.metadata["author_username"]
    full_text = x_api.full_text(fresh_data)

    # Check if content actually changed (idempotency)
    content_changed = source.raw_content != full_text

    source.update!(
      raw_content: full_text,
      title: "Tweet by @#{author_username}",
      metadata: source.metadata.merge(
        "author_username" => author_username,
        "author_id" => fresh_data["author_id"],
        "author_profile_image_url" => fresh_data.dig("author", "profile_image_url"),
        "public_metrics" => fresh_data["public_metrics"],
        "refreshed_at" => Time.current.iso8601
      )
    )

    # Download/refresh author avatar on S3
    if fresh_data.dig("author", "profile_image_url").present? && source.metadata["author_avatar_cdn_url"].blank?
      TweetAuthorAvatarService.download_and_store(
        username: author_username,
        url: fresh_data.dig("author", "profile_image_url"),
        content_source: source
      )
    end

    if content_changed
      log "    Content updated"
      stats[:tweets] += 1
    else
      log "    Content unchanged (skipped)"
    end

    # Re-process media using ContentMediaProcessor (handles deduplication internally)
    refresh_media_for_tweet!(source, fresh_data, stats)
  rescue => e
    stats[:errors] << "Tweet #{source.metadata&.dig('tweet_id')}: #{e.message}"
  end

  def refresh_youtube_source!(source, stats)
    video_id = source.metadata&.dig("video_id") || YoutubeUrlDetector.extract_video_id(source.source_url)
    unless video_id
      stats[:errors] << "Source ##{source.id} has no video_id"
      return
    end

    log ""
    log "=" * 60
    log "REFRESHING YOUTUBE VIDEO: #{source.source_url}"
    log "=" * 60
    log "  Source ID: #{source.id}"
    log "  Video ID: #{video_id}"

    source.mark_crawling!

    begin
      result = YoutubeTranscriptService.new(verbose: @verbose).fetch_transcript(video_id)

      if result[:success]
        source.update!(
          title: result[:title] || source.title,
          raw_content: result[:transcript],
          word_count: result[:transcript]&.split(/\s+/)&.count,
          crawl_status: :crawl_complete,
          last_fetched_at: Time.current,
          metadata: source.metadata.merge(
            "channel" => result[:channel],
            "duration_seconds" => result[:duration],
            "transcript_source" => result[:source],
            "refreshed_at" => Time.current.iso8601
          )
        )

        stats[:articles] += 1
        log "  Transcript refreshed: #{result[:transcript]&.length || 0} chars"

        # Trigger summarization if needed
        if source.needs_summary?
          log "  Triggering summarization..."
          ContentSummarizer.new(source, verbose: @verbose).summarize!
        end

        # Re-process thumbnail
        ContentMediaProcessor.process(source, verbose: @verbose)
      else
        source.update!(
          crawl_status: :crawl_error,
          last_error: result[:error]
        )
        stats[:errors] << "YouTube #{video_id}: #{result[:error]}"
        log "  ERROR: #{result[:error]}"
      end
    rescue => e
      source.mark_crawl_error!(e.message)
      stats[:errors] << "YouTube #{video_id}: #{e.message}"
      log "  ERROR: #{e.message}"
    end
  end

  def refresh_article_source!(source, stats)
    url = source.source_url
    log ""
    log "=" * 60
    log "REFRESHING ARTICLE/DOCUMENT: #{url}"
    log "=" * 60
    log "  Source ID: #{source.id}"
    log "  Source type: #{source.source_type}"
    log "  Current media count: #{source.content_media.count}"

    # Check for PDF - use specialized extraction
    if source.pdf? || PdfUrlDetector.pdf_url?(url)
      log "  Detected PDF - using PdfExtractionService..."
      begin
        source.update!(source_type: :pdf_document) unless source.pdf?
        PdfExtractionService.new(source, verbose: @verbose).extract!
        PdfHostingService.new(source, verbose: @verbose).host!
        stats[:articles] += 1
        log "  PDF extracted: #{source.raw_content&.length || 0} chars, #{source.pdf_page_count || 0} pages"
        return
      rescue => e
        log "  PDF extraction ERROR: #{e.message}"
        stats[:errors] << "Failed to extract PDF #{url}: #{e.message}"
        return
      end
    end

    # Re-crawl via Firecrawl for regular articles
    log "  Calling Firecrawl..."
    begin
      result = FirecrawlService.scrape(url)
      log "  Firecrawl returned #{result[:content]&.length || 0} chars"

      # Check if redirect went to YouTube or PDF
      final_url = result[:source_url] || url
      if final_url != url
        log "  Redirect detected: #{final_url.truncate(60)}"

        if YoutubeUrlDetector.youtube_url?(final_url)
          log "  Redirected to YouTube - skipping (videos attached as media)"
          return
        elsif PdfUrlDetector.pdf_url?(final_url)
          log "  Redirected to PDF - switching to PDF extraction"
          source.update!(source_url: final_url, source_type: :pdf_document)
          PdfExtractionService.new(source, verbose: @verbose).extract!
          PdfHostingService.new(source, verbose: @verbose).host!
          stats[:articles] += 1
          return
        end
      end
    rescue FirecrawlService::Error => e
      log "  Firecrawl ERROR: #{e.message}"
      stats[:errors] << "Failed to crawl #{url}: #{e.message}"
      return
    end

    # Update the content source
    # Merge Firecrawl metadata (contains og:image, ogImage, description, etc.)
    # This matches ThreadIngestionService behavior - ContentMediaProcessor extracts og_image
    source.update!(
      raw_content: result[:content],
      title: result[:title] || source.title,
      metadata: source.metadata.merge(result[:metadata] || {}).merge(
        "refreshed_at" => Time.current.iso8601
      ),
      crawl_status: :crawl_complete
    )

    stats[:articles] += 1
    log "  Crawled #{result[:content]&.length || 0} chars"

    # Re-process media (og:image + body images) using ContentMediaProcessor
    # Share our log file so we can see detailed image processing logs
    ContentMediaProcessor.shared_log_file = @log_file
    ContentMediaProcessor.process(source, verbose: true)
    ContentMediaProcessor.shared_log_file = nil
  rescue => e
    log "  ERROR: #{e.message}"
    stats[:errors] << "Article #{source.source_url.truncate(40)}: #{e.message}"
  end

  # Re-process media for a tweet source using ContentMediaProcessor
  # This handles deduplication internally (won't re-download existing media)
  def refresh_media_for_tweet!(source, tweet_data, stats)
    media_includes = tweet_data["_media_includes"] || []
    return if media_includes.empty?

    # Count media before processing
    media_count_before = source.content_media.count

    # Use ContentMediaProcessor which handles deduplication
    ContentMediaProcessor.process(source, context: {
      x_api_media: media_includes,
      tweet_data: tweet_data
    }, verbose: @verbose)

    # Count new media added
    media_count_after = source.content_media.count
    new_media = media_count_after - media_count_before

    if new_media > 0
      log "    Added #{new_media} new media"
      stats[:media] += new_media
    end
  end

  # Discover and attach missing content from tweets in the bundle
  #
  # Delegates to ThreadIngestionService for consistent, idempotent processing of:
  # - NEW thread items (replies by the same author in the conversation)
  # - Retweets/quotes (referenced tweets)
  # - Linked articles (URLs in tweet)
  # - Media (images, videos)
  #
  # Returns hash with :added_tweets, :added_articles, :errors
  def discover_missing_content!
    stats = { added_tweets: 0, added_articles: 0, added_thread_items: 0, errors: [] }
    x_api = XApiService.new

    # Get the root tweet source
    root_source = @bundle.root_content_source
    return stats unless root_source&.source_type == "tweet"

    tweet_id = root_source.metadata&.dig("tweet_id")
    return stats unless tweet_id

    # Fetch fresh tweet data to get referenced tweets and URLs
    tweet_data = x_api.fetch_tweet(tweet_id)
    return stats unless tweet_data

    # Count items before processing
    items_before = @bundle.content_bundle_items.count

    # Use ThreadIngestionService for idempotent processing
    # It handles: quotes, URLs, media, and adds to bundle automatically
    # Get the x_account for @garrytan (or first tracked account)
    x_account = XAccount.find_by(username: "garrytan") || XAccount.first
    return stats unless x_account

    # Re-ingest into the bundle's existing newsroom — never cross-write
    # to another newsroom's row space.
    ingestion_service = ThreadIngestionService.new(x_account, verbose: @verbose, newsroom: @bundle.newsroom)

    # IMPORTANT: Re-fetch the full thread to discover new replies
    conversation_id = tweet_data["conversation_id"]
    author_id = tweet_data["author_id"]

    if conversation_id && author_id
      log "  Fetching full thread (conversation_id: #{conversation_id})..."
      thread_tweets = x_api.fetch_thread(conversation_id, author_id: author_id)
      log "    Found #{thread_tweets.length} tweets in thread"

      # Sort by created_at to maintain thread order
      thread_tweets.sort_by! { |t| Time.parse(t["created_at"]) }

      thread_tweets.each_with_index do |thread_tweet, position|
        thread_tweet_id = thread_tweet["id"]

        # Skip if this tweet is already in the bundle
        next if bundle_has_tweet?(thread_tweet_id)
        # Skip the root tweet itself (already in bundle)
        next if thread_tweet_id == tweet_id

        log "  Discovering new thread item #{thread_tweet_id} (position #{position})..."

        # Create ContentSource for the new thread tweet
        thread_source = ingestion_service.send(:create_content_source, thread_tweet, role: :thread_item, parent: root_source)

        if thread_source
          # Add to bundle as thread_item
          max_position = @bundle.content_bundle_items.maximum(:position).to_i
          ContentBundleItem.create!(
            content_bundle: @bundle,
            content_source: thread_source,
            role: :thread_item,
            position: max_position + 1
          )
          stats[:added_thread_items] += 1
          log "    Added new thread item to bundle"

          # Process URLs and media for this tweet
          ingestion_service.send(:ingest_tasks, thread_tweet, thread_source, @bundle, 1)
        end
      end
    end

    # Process referenced tweets (retweets, quotes)
    referenced = tweet_data["referenced_tweets"] || []
    referenced.each do |ref|
      ref_type = ref["type"]
      ref_id = ref["id"]
      ref_tweet = ref["tweet"]

      next unless ref_id
      next if ref_type == "replied_to"  # Skip replies

      # Check if already in bundle
      next if bundle_has_tweet?(ref_id)

      log "  Discovering missing #{ref_type} tweet #{ref_id}..."

      # Get full tweet data if not included
      ref_tweet_data = ref_tweet || x_api.fetch_tweet(ref_id)
      unless ref_tweet_data
        stats[:errors] << "Failed to fetch #{ref_type} tweet #{ref_id}"
        next
      end

      # Use ingestion service to create source (idempotent)
      ref_source = ingestion_service.send(:create_content_source, ref_tweet_data, role: :quoted, parent: nil)

      if ref_source
        # Add to bundle if not already there
        unless @bundle.content_bundle_items.exists?(content_source: ref_source)
          position = @bundle.content_bundle_items.maximum(:position).to_i + 1
          ContentBundleItem.create!(
            content_bundle: @bundle,
            content_source: ref_source,
            role: :quoted,
            position: position
          )
          log "    Added #{ref_type} tweet to bundle"
          stats[:added_tweets] += 1

          # Process URLs and media for this tweet
          ingestion_service.send(:ingest_tasks, ref_tweet_data, ref_source, @bundle, 1)
        end
      end
    end

    # Process URLs from root tweet (idempotent - uses ContentSource.url_exists?)
    ingestion_service.send(:process_urls, tweet_data, root_source, @bundle)

    # Count items after processing
    items_after = @bundle.content_bundle_items.count
    new_items = items_after - items_before

    if new_items > 0
      stats[:added_articles] = new_items - stats[:added_tweets] - stats[:added_thread_items]
    end

    stats
  rescue => e
    log "Error discovering missing content: #{e.message}"
    log e.backtrace.first(5).join("\n")
    stats[:errors] << e.message
    stats
  end

  # Check if bundle already has a tweet with given ID
  def bundle_has_tweet?(tweet_id)
    @bundle.content_sources.where(source_type: "tweet")
      .where("metadata->>'tweet_id' = ?", tweet_id).exists?
  end

  # Ensure bundle has proper ContentBundleItem records
  # Repairs orphaned bundles that have root_content_source but no items
  def ensure_bundle_items_exist!
    root_source = @bundle.root_content_source
    return unless root_source

    # Check if root item exists
    root_item = @bundle.content_bundle_items.find_by(content_source: root_source)
    unless root_item
      log "  Repairing bundle: creating missing root item for source ##{root_source.id}"
      ContentBundleItem.create!(
        content_bundle: @bundle,
        content_source: root_source,
        role: :root,
        position: 0
      )
    end

    # Log bundle item count for debugging
    item_count = @bundle.content_bundle_items.count
    source_count = @bundle.content_sources.count
    log "  Bundle has #{item_count} items, #{source_count} content sources"
  end

  def log(message)
    timestamp = Time.current.strftime("%H:%M:%S")
    formatted = "[#{timestamp}] #{message}"

    # Always write to log file
    @log_file&.puts(formatted)

    # Also write to stdout if verbose
    if @verbose
      puts "[ReingestService] #{message}"
      $stdout.flush
    end

    Rails.logger.info "[ReingestService] #{message}"
  end

  def clear_async_job_fields
    return unless @post&.persisted?
    @post.update!(async_job_type: nil, async_job_started_at: nil)
  end

  def close_log
    @log_file&.close
  end
end
