# Builds ContentBundles for archive tweets
# Creates bundles for both single tweets and thread bundles with linked articles
class ArchiveBundleBuilder
  attr_reader :verbose

  def initialize(verbose: false)
    @verbose = verbose
    @stats = { singles: 0, threads: 0, skipped: 0 }
  end

  # Build all bundles for archive tweets
  def build_all
    # First, build bundles for simple tweets (not part of threads)
    build_simple_bundles

    # Then, build thread bundles
    build_thread_bundles

    log "[BundleBuilder] Complete: #{@stats[:singles]} singles, #{@stats[:threads]} threads, #{@stats[:skipped]} skipped"
    @stats
  end

  private

  def build_simple_bundles
    # Find archive tweets that are originals and don't already have bundles
    archive_sources = find_unbundled_archive_tweets
      .where("metadata->>'tweet_type' = ?", "original")

    archive_sources.find_each do |source|
      # Skip if this tweet is part of a thread
      next if part_of_thread?(source)

      build_bundle_for(source)
      @stats[:singles] += 1
    rescue => e
      log "[BundleBuilder] Failed for #{source.id}: #{e.message}"
      @stats[:skipped] += 1
    end
  end

  def build_thread_bundles
    # Find thread roots (original tweets that have self-reply children)
    thread_roots = find_thread_roots

    thread_roots.each do |root|
      build_thread_bundle(root)
      @stats[:threads] += 1
    rescue => e
      log "[BundleBuilder] Failed thread for #{root.id}: #{e.message}"
      @stats[:skipped] += 1
    end
  end

  def build_bundle_for(source)
    # Skip if bundle already exists
    return nil if bundle_exists?(source)

    # Use the existing ContentBundleBuilder
    ContentBundleBuilder.new(source).build
  end

  def build_thread_bundle(root)
    # Skip if bundle already exists
    return nil if bundle_exists?(root)

    # Collect all tweets in this thread
    thread_tweets = collect_thread_chain(root)

    # Collect all linked articles from the thread
    linked_articles = thread_tweets.flat_map { |t| find_linked_articles(t) }.uniq

    # Create the bundle
    bundle = ContentBundle.create!(
      root_content_source: root,
      bundle_type: :thread,
      published_at: root.published_at,
      display_headline: root.title,
      primary_author: root.metadata&.dig("author_username") || "garrytan",
      feed_eligible: true,
      metadata: {
        "thread_length" => thread_tweets.count,
        "linked_article_count" => linked_articles.count,
        "authors" => ["garrytan"]
      }
    )

    # Add thread tweets as items
    thread_tweets.each_with_index do |tweet, index|
      role = index == 0 ? :root : :thread_item
      ContentBundleItem.create!(
        content_bundle: bundle,
        content_source: tweet,
        role: role,
        position: index
      )
    end

    # Add linked articles
    linked_articles.each_with_index do |article, index|
      ContentBundleItem.create!(
        content_bundle: bundle,
        content_source: article,
        role: :linked_article,
        position: thread_tweets.count + index
      )
    end

    log "[BundleBuilder] Built thread bundle for #{root.id} with #{thread_tweets.count} tweets and #{linked_articles.count} articles"

    bundle
  end

  def find_unbundled_archive_tweets
    ContentSource.where(source_type: :tweet)
      .where("metadata->>'source' IN (?)", %w[twitter_archive twitter_archive_note])
      .where.not(id: ContentBundleItem.where(role: :root).select(:content_source_id))
  end

  def find_thread_roots
    # Find original tweets that have self-reply children in the same conversation
    ContentSource.where(source_type: :tweet)
      .where("metadata->>'source' IN (?)", %w[twitter_archive twitter_archive_note])
      .where("metadata->>'tweet_type' = ?", "original")
      .where(conversation_id: nil)  # Thread roots don't have conversation_id set from archive
      .select do |source|
        has_thread_children?(source)
      end
  end

  def part_of_thread?(source)
    # Check if this tweet has self-reply children
    has_thread_children?(source)
  end

  def has_thread_children?(source)
    tweet_id = source.metadata&.dig("tweet_id")
    return false unless tweet_id

    ContentSource.where(source_type: :tweet)
      .where("metadata->>'in_reply_to_status_id' = ?", tweet_id)
      .where("metadata->>'source' IN (?)", %w[twitter_archive twitter_archive_note])
      .exists?
  end

  def collect_thread_chain(root)
    chain = [root]
    tweet_id = root.metadata&.dig("tweet_id")

    loop do
      # Find the next tweet in the thread (self-reply)
      next_tweet = ContentSource.where(source_type: :tweet)
        .where("metadata->>'in_reply_to_status_id' = ?", tweet_id)
        .where("metadata->>'source' IN (?)", %w[twitter_archive twitter_archive_note])
        .first

      break unless next_tweet

      chain << next_tweet
      tweet_id = next_tweet.metadata&.dig("tweet_id")

      # Safety limit
      break if chain.length > 50
    end

    chain
  end

  def find_linked_articles(tweet_source)
    # Extract URLs from the tweet's raw_content and find matching ContentSources
    urls = extract_external_urls(tweet_source.raw_content)
    return [] if urls.empty?

    ContentSource.where(source_type: :news)
      .where(source_url: urls.map { |u| ContentSource.canonicalize_url(u) })
      .to_a
  end

  def extract_external_urls(text)
    return [] if text.blank?

    urls = URI.extract(text, %w[http https])
    urls.reject { |u| u.match?(/x\.com|twitter\.com|t\.co/) }
  end

  def bundle_exists?(source)
    ContentBundle.exists?(root_content_source: source)
  end

  def log(message)
    if verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info message
  end
end
