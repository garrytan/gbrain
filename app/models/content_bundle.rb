class ContentBundle < ApplicationRecord
  # Skip callbacks during seed import
  cattr_accessor :skip_callbacks_for_import, default: false

  has_neighbors :embedding

  belongs_to :root_content_source, class_name: "ContentSource", optional: true
  validates :root_content_source, presence: true, unless: :voice_extraction?
  belongs_to :promoted_by, class_name: "ContentBundle", optional: true
  has_many :content_bundle_items, dependent: :destroy
  has_many :content_sources, through: :content_bundle_items
  has_one :post
  has_many :promoted_bundles, class_name: "ContentBundle", foreign_key: :promoted_by_id
  has_many :writing_voices, foreign_key: :extraction_bundle_id, dependent: :nullify
  has_many :voice_lab_runs, dependent: :nullify

  enum :bundle_type, {
    single: "single",
    thread: "thread",
    quote_thread: "quote_thread",
    repost: "repost",
    repost_thread: "repost_thread",
    voice_extraction: "voice_extraction"
  }

  enum :completeness_status, {
    completeness_pending: "pending",
    incomplete: "incomplete",
    bundle_complete: "complete"
  }, prefix: :completeness

  validates :bundle_type, presence: true

  # Worthiness evaluation now happens in ProcessJob (v0.13)
  # Removed: after_create_commit :queue_worthiness_evaluation
  # Propagate worthiness to all items when bundle is created/updated with worthy root
  after_commit :propagate_worthiness_to_items, on: [:create, :update]

  scope :feed_eligible, -> { where(feed_eligible: true) }
  scope :by_published_at, -> { order(published_at: :desc) }
  scope :recent, ->(since = 48.hours.ago) { where("published_at > ?", since) }

  # Completeness scopes (use DB values for where clauses)
  scope :complete_bundles, -> { where(completeness_status: "complete") }
  scope :incomplete_bundles, -> { where(completeness_status: "incomplete") }
  scope :pending_completeness, -> { where(completeness_status: "pending") }
  scope :ready_for_post_generation, -> { complete_bundles.worthy.where.missing(:post) }

  # Worthiness scopes
  scope :worthy, -> { where(post_worthy: true) }
  scope :not_worthy, -> { where(post_worthy: false) }
  scope :worthiness_unevaluated, -> { where(post_worthy: nil) }
  scope :needs_post_generation, -> { worthy.where.missing(:post) }

  # Promotion scopes
  scope :promoted, -> { where.not(promoted_at: nil) }
  scope :not_promoted, -> { where(promoted_at: nil) }
  scope :with_embedding, -> { where.not(embedding: nil) }
  scope :promotable_candidates, -> { not_worthy.not_promoted.with_embedding }

  # Find or create a bundle for a tweet
  def self.for_tweet(content_source)
    for_source(content_source)
  end

  # Find or create a bundle for any feedable content source
  def self.for_source(content_source)
    return nil unless content_source.source_type.in?(ContentBundleBuilder::FEEDABLE_SOURCE_TYPES)

    # Check for existing bundle
    existing = joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: content_source.id, role: :root })
      .first

    return existing if existing

    # Build a new bundle
    ContentBundleBuilder.new(content_source).build
  end

  # Generate or return cached formatted context for AI
  def formatted_context_for_ai
    # Return cached if fresh (within 1 hour)
    if formatted_context.present? && context_generated_at.present? && context_generated_at > 1.hour.ago
      return formatted_context
    end

    # Regenerate
    new_context = ContentBundleFormatter.new(self).format
    update!(
      formatted_context: new_context,
      context_generated_at: Time.current
    )

    new_context
  end

  # Force regeneration of formatted context (ignores cache)
  def regenerate_formatted_context!
    new_context = ContentBundleFormatter.new(self).format
    update!(
      formatted_context: new_context,
      context_generated_at: Time.current
    )
    new_context
  end

  # Re-embed using rich post content (title + TLDR + body).
  # Called after post generation to replace the short topic_summary embedding
  # with one that captures the full article, giving meaningful cosine distances.
  def embed_from_post!
    return unless post.present?

    sc = post.structured_content || {}
    parts = [post.title]
    parts << sc["tldr"] if sc["tldr"].present?
    parts << sc["body"].to_s.truncate(2000) if sc["body"].present?
    text = parts.join("\n\n")
    return if text.strip.length < 20

    emb = EmbeddingService.embed(text)
    update_column(:embedding, emb) if emb
  end

  # Check if bundle has meaningful context beyond a single tweet
  def has_context?
    thread? || quote_thread? || repost? || repost_thread? || content_bundle_items.count > 1
  end

  # ─────────────────────────────────────────────────────────
  # Completeness Tracking
  # ─────────────────────────────────────────────────────────

  # Check completeness and update status
  # Returns hash with :complete, :issues
  def check_completeness!
    issues = []

    # Roles where media errors are supplementary (don't block pipeline)
    supplementary_roles = %w[linked_article rag_discovered].to_set

    content_bundle_items.includes(content_source: :content_media).each do |item|
      source = item.content_source
      is_supplementary = supplementary_roles.include?(item.role)

      # Check for errored crawls (articles)
      if source.crawl_crawl_error?
        label = source.crawl_failed_permanently? ? "permanently failed" : "crawl error"
        issues << "ContentSource ##{source.id}: #{label} - #{source.last_error&.truncate(100)}"
      end

      # Check for errored media (skip supplementary items — their text content matters, not images)
      next if is_supplementary

      source.content_media.each do |media|
        if media.status_error?
          label = media.failed_permanently? ? "permanently failed" : "error"
          issues << "ContentMedia ##{media.id}: #{label} - #{media.last_error&.truncate(100)}"
        elsif media.status_pending? || media.status_downloading?
          issues << "ContentMedia ##{media.id}: still #{media.processing_status}"
        end
      end
    end

    is_complete = issues.empty?

    update!(
      completeness_status: is_complete ? :bundle_complete : :incomplete,
      incomplete_reason: issues.any? ? issues.to_json : nil
    )

    { complete: is_complete, issues: issues }
  end

  def mark_complete!
    update!(completeness_status: :bundle_complete, incomplete_reason: nil)
  end

  def mark_incomplete!(reasons)
    update!(
      completeness_status: :incomplete,
      incomplete_reason: reasons.is_a?(Array) ? reasons.to_json : reasons
    )
  end

  def incomplete_issues
    return [] unless incomplete_reason.present?
    JSON.parse(incomplete_reason) rescue [incomplete_reason]
  end

  private

  def from_garry?
    root_content_source&.metadata&.dig("author_username") == "garrytan"
  end

  def propagate_worthiness_to_items
    # Get worthiness from root's XPost
    return unless root_content_source&.x_post&.garrylist_worthy?

    # Mark all bundle items as worthy (they inherit worthiness from root)
    content_sources.where(garrylist_worthy: [nil, false]).find_each do |source|
      source.update!(garrylist_worthy: true)
    end
  end
end
