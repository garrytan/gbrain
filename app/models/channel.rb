class Channel < ApplicationRecord
  has_many :content_classifications, dependent: :destroy
  has_many :content_sources, through: :content_classifications
  has_many :post_classifications, dependent: :destroy
  has_many :posts, through: :post_classifications
  has_many :user_channel_preferences, dependent: :destroy
  has_neighbors :embedding

  CHANNEL_TYPES = %w[issue race proposition politician].freeze

  validates :channel_type, presence: true, inclusion: { in: CHANNEL_TYPES }
  validates :name, presence: true, uniqueness: true
  validates :display_name, presence: true

  scope :active, -> { where(is_active: true) }
  scope :ordered, -> { order(position: :asc, display_name: :asc) }
  scope :issues, -> { where(channel_type: "issue") }
  scope :races, -> { where(channel_type: "race") }
  scope :propositions, -> { where(channel_type: "proposition") }
  scope :politicians, -> { where(channel_type: "politician") }

  # Find a channel matching a user's issue/politician mention
  # Uses fuzzy matching on name, display_name, and keywords
  def self.find_for_issue(query)
    return nil if query.blank?

    normalized = query.downcase.strip

    # Try exact match on name first
    exact = find_by("LOWER(name) = ?", normalized)
    return exact if exact

    # Try display_name match
    display = find_by("LOWER(display_name) = ?", normalized)
    return display if display

    # Try partial match on name or display_name
    partial = where("LOWER(name) LIKE ? OR LOWER(display_name) LIKE ?", "%#{normalized}%", "%#{normalized}%").first
    return partial if partial

    # Try keyword matching (keywords is a jsonb array)
    if column_names.include?("keywords")
      # Use jsonb containment operator for array of strings
      keyword_match = where("keywords @> ?", [normalized].to_json).first
      return keyword_match if keyword_match
    end

    # Semantic search using embeddings if available
    # Skip in test environment to avoid API calls
    if column_names.include?("embedding") && !Rails.env.test?
      begin
        query_embedding = EmbeddingService.embed(query)
        if query_embedding
          nearest = active.nearest_neighbors(:embedding, query_embedding, distance: "cosine").limit(1).first
          return nearest if nearest
        end
      rescue StandardError => e
        Rails.logger.warn("[Channel.find_for_issue] Embedding search failed: #{e.message}")
      end
    end

    nil
  end

  def issue?
    channel_type == "issue"
  end

  def race?
    channel_type == "race"
  end

  def proposition?
    channel_type == "proposition"
  end

  def politician?
    channel_type == "politician"
  end
end
