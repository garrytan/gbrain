# frozen_string_literal: true

require "json"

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

      # Create content sources first
      sources = create_content_sources
      root_source = sources.find { |s| s[:role] == "root" }[:source]

      # Create bundle
      bundle = create_bundle(root_source)

      # Create bundle items
      sources.each_with_index do |source_data, index|
        bundle.content_bundle_items.create!(
          content_source: source_data[:source],
          role: source_data[:role],
          position: index
        )
      end

      # Create linked articles and tweet_links
      create_linked_articles(root_source)

      # Create images (content_media)
      create_images(root_source)

      bundle
    end
  end

  private

  def ensure_garry_tan_user
    User.find_or_create_by!(email_address: User::GARRY_TAN_EMAIL) do |user|
      user.password = SecureRandom.hex(16)
      user.verification_status = :verified
      user.admin = true
    end
  end

  def create_content_sources
    @data["content_sources"].map do |source_data|
      source = ContentSource.create!(
        source_url: source_data["source_url"],
        source_type: source_data["source_type"],
        raw_content: source_data["raw_content"],
        title: source_data["title"],
        author: source_data["author"],
        conversation_id: source_data["conversation_id"],
        thread_position: source_data["thread_position"],
        metadata: source_data["metadata"] || {},
        published_at: Time.current
      )

      { source: source, role: source_data["role"] }
    end
  end

  def create_bundle(root_source)
    bundle_data = @data["bundle"]

    ContentBundle.create!(
      id: bundle_data["id"],
      bundle_type: bundle_data["bundle_type"],
      root_content_source: root_source,
      feed_eligible: bundle_data["feed_eligible"] || false,
      post_worthy: bundle_data["post_worthy"],
      published_at: Time.current
    )
  end

  def create_linked_articles(root_source)
    return if (@data["linked_articles"] || []).empty?

    # Find or create XAccount for garrytan
    x_account = XAccount.find_or_create_by!(username: "garrytan") do |xa|
      xa.x_id = "11768582"
      xa.display_name = "Garry Tan"
    end

    (@data["linked_articles"] || []).each do |article_data|
      article = ContentSource.create!(
        source_url: article_data["source_url"],
        source_type: article_data["source_type"],
        title: article_data["title"],
        raw_content: article_data["raw_content"],
        metadata: article_data["metadata"] || {},
        published_at: Time.current
      )

      # Create tweet_link relationship
      TweetLink.create!(
        tweet: root_source,
        linked_content: article,
        x_account: x_account,
        sentiment: :neutral
      )
    end
  end

  def create_images(root_source)
    (@data["images"] || []).each_with_index do |image_data, index|
      ContentMedia.create!(
        content_source: root_source,
        media_type: image_data["media_type"],
        original_url: image_data["original_url"],
        extracted_text: image_data["extracted_text"],
        position: index
      )
    end
  end
end
