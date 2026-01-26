# Re-ingests a ContentBundle's source content IN PLACE while preserving everything
#
# This service refreshes content WITHOUT deleting anything:
# 1. Keeps the same Bundle (same ID, same references)
# 2. Keeps the same Post and all its permaslugs
# 3. Re-fetches fresh data from X API for tweet sources
# 4. Re-crawls articles via Firecrawl
# 5. Re-processes media (downloads, OCR)
# 6. Clears cached context so it regenerates
# 7. Regenerates the post content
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

  def initialize(post, verbose: false, logger: nil)
    @post = post
    @bundle = post.content_bundle
    @verbose = verbose
  end

  # Full reingest in place - refreshes all sources, regenerates post
  #
  # Returns hash with :success, :post, :bundle, :error
  def reingest!
    unless @bundle
      return { success: false, error: "Post has no content bundle" }
    end

    root_source = @bundle.root_content_source
    unless root_source&.source_type == "tweet"
      return { success: false, error: "Bundle root is not a tweet" }
    end

    root_tweet_id = root_source.metadata&.dig("tweet_id")
    unless root_tweet_id
      return { success: false, error: "Root source has no tweet_id" }
    end

    log "Reingesting bundle ##{@bundle.id} for post ##{@post.id} IN PLACE"
    log "  Root tweet: #{root_tweet_id}"

    # Mark post as reingesting
    @post.update!(generation_status: "reingesting", status: "draft")

    # Ensure bundle items exist (repair orphaned bundles)
    ensure_bundle_items_exist!

    # Refresh all content sources in the bundle
    refresh_stats = { tweets: 0, articles: 0, media: 0, errors: [] }

    @bundle.content_sources.each do |source|
      case source.source_type
      when "tweet"
        refresh_tweet_source!(source, refresh_stats)
      when "news", "article"
        refresh_article_source!(source, refresh_stats)
      end
    end

    log "Refresh complete: #{refresh_stats[:tweets]} tweets, #{refresh_stats[:articles]} articles, #{refresh_stats[:media]} media"
    if refresh_stats[:errors].any?
      log "  Errors: #{refresh_stats[:errors].join(', ')}"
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
    { success: true, post: @post, bundle: @bundle }
  rescue => e
    log "Error during reingest: #{e.message}"
    log e.backtrace.first(5).join("\n") if @verbose
    @post.update!(generation_status: "failed") if @post.persisted?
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
        "public_metrics" => fresh_data["public_metrics"],
        "refreshed_at" => Time.current.iso8601
      )
    )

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

  def refresh_article_source!(source, stats)
    url = source.source_url
    log "  Refreshing article #{url.truncate(60)}..."

    # Re-crawl via Firecrawl
    firecrawl = FirecrawlService.new
    result = firecrawl.scrape(url)

    unless result[:success]
      stats[:errors] << "Failed to crawl #{url}: #{result[:error]}"
      return
    end

    # Update the content source
    source.update!(
      raw_content: result[:markdown] || result[:content],
      title: result[:title] || source.title,
      metadata: source.metadata.merge(
        "og_image" => result[:og_image],
        "description" => result[:description],
        "refreshed_at" => Time.current.iso8601
      ),
      crawl_status: :crawl_complete
    )

    stats[:articles] += 1

    # Re-process article images if og_image changed
    if result[:og_image].present?
      refresh_og_image!(source, result[:og_image], stats)
    end
  rescue => e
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

  # Re-process og:image for an article source
  # Only downloads if not already present
  def refresh_og_image!(source, og_image_url, stats)
    return if og_image_url.blank?

    # Check if og:image already exists and is attached
    existing_og = source.content_media.find_by(original_url: og_image_url)
    return if existing_og&.file&.attached?

    # Find or create og:image media
    og_media = existing_og || source.content_media.create!(
      media_type: :og_image,
      original_url: og_image_url,
      processing_status: :downloading
    )

    begin
      ContentMediaProcessor.download_and_attach!(og_media)
      og_media.update!(processing_status: :complete)
      log "    Added og:image"
      stats[:media] += 1
    rescue => e
      og_media.update!(processing_status: :error, last_error: e.message)
      stats[:errors] << "og:image: #{e.message}"
    end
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
    return unless @verbose
    puts "[ReingestService] #{message}"
    $stdout.flush
    Rails.logger.info "[ReingestService] #{message}"
  end
end
