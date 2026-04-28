# Discovers and adds missing content to a ContentBundle
#
# Fetches fresh data from X API to find:
# - New thread items (replies by the same author)
# - Quoted/retweeted tweets that aren't in the bundle
# - URLs from tweets that haven't been crawled yet
#
# Creates ContentSources with crawl_status: pending (actual crawling
# happens later in parallel I/O)
#
# Usage:
#   service = ContentDiscoveryService.new(bundle, verbose: true)
#   stats = service.discover!
#   # => { added_tweets: 2, added_thread_items: 3, added_articles: 1, errors: [] }
#
class ContentDiscoveryService
  include VerboseLogging

  def initialize(bundle, verbose: false)
    @bundle = bundle
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Discover and attach missing content from tweets in the bundle
  #
  # Returns hash with :added_tweets, :added_thread_items, :added_articles, :errors
  def discover!
    @stats = { added_tweets: 0, added_articles: 0, added_thread_items: 0, errors: [] }
    @x_api = XApiService.new

    # Get the root tweet source
    root_source = @bundle.root_content_source
    return @stats unless root_source&.source_type == "tweet"

    tweet_id = root_source.metadata&.dig("tweet_id")
    return @stats unless tweet_id

    # Fetch fresh tweet data
    tweet_data = @x_api.fetch_tweet(tweet_id)
    return @stats unless tweet_data

    # Count items before processing
    items_before = @bundle.content_bundle_items.count

    # Get X account for ingestion service
    x_account = find_x_account
    return @stats unless x_account

    # Discovery writes per-newsroom rows into the bundle's newsroom.
    @ingestion_service = ThreadIngestionService.new(x_account, verbose: @verbose, newsroom: @bundle.newsroom)

    # Discover new thread items
    discover_thread_items(tweet_data, root_source)

    # Discover referenced tweets (retweets, quotes)
    discover_referenced_tweets(tweet_data)

    # Discover URLs from root tweet
    discover_urls(tweet_data, root_source)

    # Count items after processing
    items_after = @bundle.content_bundle_items.count
    new_items = items_after - items_before

    if new_items > 0
      @stats[:added_articles] = new_items - @stats[:added_tweets] - @stats[:added_thread_items]
    end

    @stats
  rescue => e
    log "[ContentDiscoveryService] Error: #{e.message}"
    log e.backtrace.first(5).join("\n")
    @stats[:errors] << e.message
    @stats
  end

  private

  def find_x_account
    XAccount.find_by(username: "garrytan") || XAccount.first
  end

  # Discover new thread items (replies by the same author in the conversation)
  def discover_thread_items(tweet_data, root_source)
    conversation_id = tweet_data["conversation_id"]
    author_id = tweet_data["author_id"]
    return unless conversation_id && author_id

    log "Fetching full thread (conversation_id: #{conversation_id})..."
    thread_tweets = @x_api.fetch_thread(conversation_id, author_id: author_id)
    log "  Found #{thread_tweets.length} tweets in thread"

    # Sort by created_at to maintain thread order
    thread_tweets.sort_by! { |t| Time.parse(t["created_at"]) }

    thread_tweets.each_with_index do |thread_tweet, position|
      thread_tweet_id = thread_tweet["id"]
      root_tweet_id = root_source.metadata&.dig("tweet_id")

      # Skip if already in bundle or is the root tweet
      next if bundle_has_tweet?(thread_tweet_id)
      next if thread_tweet_id == root_tweet_id

      log "  Discovering new thread item #{thread_tweet_id} (position #{position})..."

      # Create ContentSource for the new thread tweet
      thread_source = @ingestion_service.send(:create_content_source, thread_tweet, role: :thread_item, parent: root_source)

      if thread_source
        # Add to bundle as thread_item
        max_position = @bundle.content_bundle_items.maximum(:position).to_i
        ContentBundleItem.create!(
          content_bundle: @bundle,
          content_source: thread_source,
          role: :thread_item,
          position: max_position + 1
        )
        @stats[:added_thread_items] += 1
        log "    Added new thread item to bundle"

        # Process URLs and media for this tweet (creates pending sources)
        @ingestion_service.send(:ingest_tasks, thread_tweet, thread_source, @bundle, 1)
      end
    end
  rescue => e
    log "  Error discovering thread items: #{e.message}"
    @stats[:errors] << "Thread discovery: #{e.message}"
  end

  # Discover referenced tweets (retweets, quotes)
  def discover_referenced_tweets(tweet_data)
    referenced = tweet_data["referenced_tweets"] || []

    referenced.each do |ref|
      ref_type = ref["type"]
      ref_id = ref["id"]
      ref_tweet = ref["tweet"]

      next unless ref_id
      next if ref_type == "replied_to"  # Skip replies (handled in thread discovery)
      next if bundle_has_tweet?(ref_id)

      log "  Discovering missing #{ref_type} tweet #{ref_id}..."

      # Get full tweet data if not included
      ref_tweet_data = ref_tweet || @x_api.fetch_tweet(ref_id)
      unless ref_tweet_data
        @stats[:errors] << "Failed to fetch #{ref_type} tweet #{ref_id}"
        next
      end

      # Use ingestion service to create source (idempotent)
      ref_source = @ingestion_service.send(:create_content_source, ref_tweet_data, role: :quoted, parent: nil)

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
          @stats[:added_tweets] += 1

          # Process URLs and media for this tweet
          @ingestion_service.send(:ingest_tasks, ref_tweet_data, ref_source, @bundle, 1)
        end
      end
    end
  rescue => e
    log "  Error discovering referenced tweets: #{e.message}"
    @stats[:errors] << "Referenced tweets: #{e.message}"
  end

  # Discover URLs from root tweet
  def discover_urls(tweet_data, root_source)
    @ingestion_service.send(:process_urls, tweet_data, root_source, @bundle)
  rescue => e
    log "  Error discovering URLs: #{e.message}"
    @stats[:errors] << "URL discovery: #{e.message}"
  end

  # Check if bundle already has a tweet with given ID
  def bundle_has_tweet?(tweet_id)
    @bundle.content_sources.where(source_type: "tweet")
      .where("metadata->>'tweet_id' = ?", tweet_id).exists?
  end
end
