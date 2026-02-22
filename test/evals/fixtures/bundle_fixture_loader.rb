# frozen_string_literal: true

require "json"
require "zlib"

# Loads bundle fixture data from JSON files and creates records in the database
# Used by eval tests to populate test database with realistic data
class BundleFixtureLoader
  class << self
    def load(fixture_name)
      fixture_path = Rails.root.join("test/evals/fixtures/#{fixture_name}.json")
      raise "Fixture not found: #{fixture_path}" unless File.exist?(fixture_path)

      data = JSON.parse(File.read(fixture_path))
      new(data).load!
    end

    # Check if a fixture's bundle already exists
    def exists?(fixture_name)
      fixture_path = Rails.root.join("test/evals/fixtures/#{fixture_name}.json")
      return false unless File.exist?(fixture_path)

      data = JSON.parse(File.read(fixture_path))
      ContentBundle.exists?(id: data["bundle"]["id"])
    end
  end

  def initialize(data)
    @data = data
  end

  def load!
    ActiveRecord::Base.transaction do
      # Ensure Garry Tan user exists (needed for PostGenerationService)
      ensure_garry_tan_user

      # Create content sources first (excluding linked_articles - they're created separately)
      sources = create_content_sources
      root_source = sources.find { |s| s[:role] == "root" }[:source]

      # Create bundle
      bundle = create_bundle(root_source)

      # Create bundle items for non-article sources — idempotent
      sources.each_with_index do |source_data, index|
        next if source_data[:role] == "linked_article"
        bundle.content_bundle_items.find_or_create_by!(content_source: source_data[:source]) do |cbi|
          cbi.role = source_data[:role]
          cbi.position = index
        end
      end

      # Create linked articles and tweet_links
      # Handle both formats: articles in content_sources with role "linked_article"
      # OR articles in a separate "linked_articles" array
      create_linked_articles_from_sources(sources, bundle)
      linked_articles = create_linked_articles_from_array(sources, bundle)

      # Create images (content_media) - pass all sources for flexible targeting
      create_images(sources, linked_articles)

      bundle
    end
  end

  private

  def ensure_garry_tan_user
    retries = 0
    begin
      # Advisory lock prevents deadlocks when multiple workers call simultaneously
      lock_key = Zlib.crc32("ensure_garry_tan_user")
      ActiveRecord::Base.connection.execute("SELECT pg_advisory_lock(#{lock_key})")
      begin
        user = User.find_or_create_by!(email_address: User::GARRY_TAN_EMAIL) do |u|
          u.password = SecureRandom.hex(16)
          u.admin = true
        end
        user.create_membership!(status: "active", membership_type: "lifetime", activation_source: "admin") unless user.membership
        user
      ensure
        ActiveRecord::Base.connection.execute("SELECT pg_advisory_unlock(#{lock_key})")
      end
    rescue ActiveRecord::Deadlocked, ActiveRecord::RecordNotUnique => e
      retries += 1
      raise if retries > 3
      sleep(0.1 * retries)
      retry
    end
  end

  def create_content_sources
    @data["content_sources"].map do |source_data|
      # Find or create to handle parallel workers loading same fixture data
      source = ContentSource.find_or_create_by!(source_url: source_data["source_url"]) do |cs|
        cs.source_type = source_data["source_type"]
        cs.raw_content = source_data["raw_content"]
        cs.title = source_data["title"]
        cs.author = source_data["author"]
        cs.conversation_id = source_data["conversation_id"]
        cs.thread_position = source_data["thread_position"]
        cs.metadata = source_data["metadata"] || {}
        cs.published_at = Time.current
      end

      {
        source: source,
        role: source_data["role"],
        linked_article_url: source_data["linked_article_url"]
      }
    end
  end

  def create_bundle(root_source)
    bundle_data = @data["bundle"]

    ContentBundle.find_or_create_by!(id: bundle_data["id"]) do |cb|
      cb.bundle_type = bundle_data["bundle_type"]
      cb.root_content_source = root_source
      cb.feed_eligible = bundle_data["feed_eligible"] || false
      cb.post_worthy = bundle_data["post_worthy"]
      cb.published_at = Time.current
    end
  end

  def create_linked_articles_from_sources(sources, bundle)
    # Find or create XAccount for garrytan
    x_account = XAccount.find_or_create_by!(username: "garrytan") do |xa|
      xa.display_name = "Garry Tan"
    end

    # Find linked_article sources
    article_sources = sources.select { |s| s[:role] == "linked_article" }

    article_sources.each do |article_data|
      article = article_data[:source]

      # Find which tweet this article is linked from
      linking_tweet_data = sources.find { |s| s[:linked_article_url] == article.source_url }
      linking_tweet = linking_tweet_data ? linking_tweet_data[:source] : sources.find { |s| s[:role] == "root" }[:source]

      # Create tweet_link relationship — idempotent
      # Uniqueness is on (linked_content_id, x_account_id), so look up by that scope
      TweetLink.find_or_create_by!(linked_content: article, x_account: x_account) do |tl|
        tl.tweet = linking_tweet
        tl.sentiment = :neutral
      end

      # Add article to bundle — idempotent
      bundle.content_bundle_items.find_or_create_by!(content_source: article) do |cbi|
        cbi.role = :linked_article
        cbi.position = bundle.content_bundle_items.count
      end
    end
  end

  # Handle "linked_articles" array format (bundle_1069 style)
  # Returns array of article ContentSources for image mapping
  def create_linked_articles_from_array(sources, bundle)
    return [] unless @data["linked_articles"].is_a?(Array)

    x_account = XAccount.find_or_create_by!(username: "garrytan") do |xa|
      xa.display_name = "Garry Tan"
    end

    root_tweet = sources.find { |s| s[:role] == "root" }&.dig(:source)
    articles = []

    @data["linked_articles"].each do |article_data|
      # Find or create the article ContentSource (parallel workers may create same URL)
      article = ContentSource.find_or_create_by!(source_url: article_data["source_url"]) do |cs|
        cs.source_type = article_data["source_type"]
        cs.raw_content = article_data["raw_content"]
        cs.title = article_data["title"]
        cs.metadata = article_data["metadata"] || {}
        cs.published_at = Time.current
      end

      # Create tweet_link relationship (link from root tweet) — idempotent
      if root_tweet
        TweetLink.find_or_create_by!(tweet: root_tweet, linked_content: article) do |tl|
          tl.x_account = x_account
          tl.sentiment = :neutral
        end
      end

      # Add article to bundle — idempotent
      bundle.content_bundle_items.find_or_create_by!(content_source: article) do |cbi|
        cbi.role = :linked_article
        cbi.position = bundle.content_bundle_items.count
      end

      articles << article
    end

    articles
  end

  def create_images(sources, linked_articles = [])
    (@data["images"] || []).each_with_index do |image_data, index|
      # Determine which content source the image belongs to
      source = if image_data["content_source_index"].present?
        # Reference by index in the content_sources array
        source_data = @data["content_sources"][image_data["content_source_index"]]
        sources.find { |s| s[:source].source_url == source_data["source_url"] }&.dig(:source)
      elsif image_data["linked_article_index"].present?
        # Reference by index in the linked_articles array
        linked_articles[image_data["linked_article_index"]]
      else
        # Default to root source
        sources.find { |s| s[:role] == "root" }&.dig(:source)
      end

      next unless source

      # Build metadata with dimensions if provided
      metadata = image_data["metadata"] || {}
      if image_data["width"] && image_data["height"]
        metadata["width"] = image_data["width"]
        metadata["height"] = image_data["height"]
      end

      ContentMedia.create!(
        content_source: source,
        media_type: image_data["media_type"],
        original_url: image_data["original_url"],
        extracted_text: image_data["extracted_text"],
        visual_description: image_data["visual_description"],
        metadata: metadata,
        position: index,
        processing_status: :complete
      )
    rescue ActiveRecord::RecordNotUnique
      # Another worker already created this media — find and use it
      ContentMedia.find_by!(content_source: source, position: index)
    end
  end
end
