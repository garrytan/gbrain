# frozen_string_literal: true

require "json"

# Loads Post fixtures for X Thread eval tests.
# Creates a Post with all fields that XThreadPromptBuilder needs.
#
# Fixture JSON structure:
#   {
#     "post": { "title": "...", "subtitle": "...", "tldr": "...", ... },
#     "outline": { "hook": "...", "screenshottable_lines": [...], ... },
#     "research_context": { "prior_takes": [...], "key_facts": [...] },
#     "body_text": "...",
#     "content_sources": [{ "source_type": "tweet", "raw_content": "...", ... }]
#   }
class XThreadFixtureLoader
  class << self
    def load(fixture_name)
      fixture_path = Rails.root.join("test/evals/fixtures/#{fixture_name}.json")
      raise "Fixture not found: #{fixture_path}" unless File.exist?(fixture_path)

      data = JSON.parse(File.read(fixture_path))
      new(data).load!
    end
  end

  def initialize(data)
    @data = data
  end

  def load!
    user = ensure_admin_user

    post = create_post(user)

    # Create sources first (bundle needs a root_content_source)
    sources = create_sources
    create_bundle(post, sources)

    post
  end

  private

  def ensure_admin_user
    User.find_or_create_by!(email_address: "garry@garryslist.org") do |u|
      u.first_name = "Garry"
      u.last_name = "Tan"
      u.admin = true
      u.password = SecureRandom.hex(16)
    end
  rescue ActiveRecord::RecordNotUnique
    # Parallel workers may race — retry find
    User.find_by!(email_address: "garry@garryslist.org")
  end

  def create_post(user)
    post_data = @data["post"]

    post = Post.find_or_initialize_by(
      title: post_data["title"],
      author: user
    )

    # tldr and body live in structured_content JSONB, not direct columns
    structured = post.structured_content || {}
    structured["tldr"] = post_data["tldr"] if post_data["tldr"].present?
    structured["body"] = @data["body_text"] if @data["body_text"].present?

    post.assign_attributes(
      subtitle: post_data["subtitle"],
      status: post_data["status"] || "published",
      generation_status: post_data["generation_status"] || "generated",
      structured_content: structured,
      outline: @data["outline"],
      research_context: @data["research_context"]
    )

    post.save!
    post
  end

  def create_sources
    source_datas = @data["content_sources"] || []
    source_datas.map do |source_data|
      ContentSource.find_or_create_by!(
        source_url: source_data["source_url"]
      ) do |cs|
        cs.source_type = source_data["source_type"] || "tweet"
        cs.raw_content = source_data["raw_content"]
        cs.title = source_data["title"]
        cs.author = source_data["author"]
        cs.metadata = source_data["metadata"] || {}
      end
    end
  end

  def create_bundle(post, sources)
    return post.content_bundle if post.content_bundle.present?
    return nil if sources.empty?

    root_source = sources.first

    bundle = ContentBundle.create!(
      bundle_type: "quote_thread",
      feed_eligible: true,
      post_worthy: true,
      root_content_source: root_source
    )

    sources.each_with_index do |source, index|
      bundle.content_bundle_items.find_or_create_by!(content_source: source) do |cbi|
        cbi.role = index == 0 ? "root" : "thread_item"
        cbi.position = index
      end
    end

    post.update!(content_bundle: bundle)
    bundle
  end
end
