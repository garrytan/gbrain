class BlockedAccount < ApplicationRecord
  # == Data Documentation ==
  # X/Twitter account that appears on a block or mute list.
  #
  # == Key Columns ==
  # x_user_id: string.
  # username: string (nullable).
  # display_name: string (nullable).
  # bio: text (nullable).
  # profile_image_url: string (nullable).
  # public_metrics: jsonb (nullable).
  # blocked_by_garrytan: boolean.
  # hydration_status: string.
  # hydrated_at: datetime (nullable).
  # metadata: jsonb (nullable).
  # notes: text (nullable).
  # tags: jsonb.
  # tag_source: string (nullable).
  # classified_at: datetime (nullable).
  # recent_tweets: jsonb (nullable).
  # diarized_summary: text (nullable).
  # enriched_at: datetime (nullable).
  # classification_reasoning: text (nullable).
  # muted_by_garrytan: boolean.

  HYDRATION_STATUSES = %w[pending hydrated suspended not_found].freeze
  TAGS = %w[political_opposition troll spam_bot hostile_media personal_harassment uncategorized].freeze

  has_many :block_list_matches, dependent: :destroy

  validates :x_user_id, presence: true, uniqueness: true
  validates :hydration_status, inclusion: { in: HYDRATION_STATUSES }
  validate :tags_in_taxonomy

  scope :pending, -> { where(hydration_status: "pending") }
  scope :hydrated, -> { where(hydration_status: "hydrated") }
  scope :suspended, -> { where(hydration_status: "suspended") }
  scope :not_found, -> { where(hydration_status: "not_found") }
  scope :blocked_by_garrytan, -> { where(blocked_by_garrytan: true) }
  scope :muted_by_garrytan, -> { where(muted_by_garrytan: true) }
  scope :classified, -> { where.not(classified_at: nil) }
  scope :unclassified, -> { where(classified_at: nil) }
  scope :enriched, -> { where.not(enriched_at: nil) }
  scope :unenriched, -> { where(enriched_at: nil) }
  scope :tagged, ->(tag) { where("tags @> ?", [tag].to_json) }

  def normalized_display_name
    display_name&.strip&.downcase
  end

  def hydrated?
    hydration_status == "hydrated"
  end

  def followers_count
    public_metrics&.dig("followers_count").to_i
  end

  private

  def tags_in_taxonomy
    return if tags.blank?
    invalid = tags - TAGS
    errors.add(:tags, "contain invalid values: #{invalid.join(', ')}") if invalid.any?
  end
end
