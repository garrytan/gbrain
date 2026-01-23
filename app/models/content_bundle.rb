class ContentBundle < ApplicationRecord
  belongs_to :root_content_source, class_name: "ContentSource"
  has_many :content_bundle_items, dependent: :destroy
  has_many :content_sources, through: :content_bundle_items

  enum :bundle_type, {
    single: "single",
    thread: "thread",
    quote_thread: "quote_thread"
  }

  validates :bundle_type, presence: true

  # Find or create a bundle for a tweet
  def self.for_tweet(content_source)
    return nil unless content_source.tweet?

    # Check for existing bundle
    existing = joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: content_source.id, role: :root })
      .first

    return existing if existing

    # Build a new bundle if the tweet has thread or quote context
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

  # Check if bundle has meaningful context beyond a single tweet
  def has_context?
    thread? || quote_thread? || content_bundle_items.count > 1
  end
end
