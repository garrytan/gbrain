class UserChannelPreference < ApplicationRecord
  # == Data Documentation ==
  # User preference for a specific content channel (follow/mute).
  #
  # == Key Columns ==
  # channel_id: integer.
  # confidence: integer (nullable).
  # reasoning: text (nullable).
  # source: string (nullable).
  # stance: string (nullable).
  # user_id: integer.

  belongs_to :user
  belongs_to :channel

  STANCES = %w[support oppose interested neutral].freeze
  SOURCES = %w[profile_issue profile_politician memory explicit reading_behavior digest_click].freeze

  validates :stance, presence: true, inclusion: { in: STANCES }
  validates :confidence, numericality: { in: 0..100 }
  validates :source, inclusion: { in: SOURCES }, allow_nil: true
  validates :user_id, uniqueness: { scope: :channel_id }

  scope :support, -> { where(stance: "support") }
  scope :oppose, -> { where(stance: "oppose") }
  scope :interested, -> { where(stance: "interested") }
  scope :high_confidence, -> { where("confidence >= 70") }
  scope :for_issues, -> { joins(:channel).where(channels: { channel_type: "issue" }) }
  scope :for_politicians, -> { joins(:channel).where(channels: { channel_type: "politician" }) }

  after_commit :invalidate_interest_embeddings_cache

  # Create or update a preference for a user and channel
  def self.upsert_preference(user:, channel:, stance:, confidence: 50, source: nil, reasoning: nil)
    preference = find_or_initialize_by(user: user, channel: channel)
    preference.update!(
      stance: stance,
      confidence: [preference.confidence || 0, confidence].max,  # Keep higher confidence
      source: source || preference.source,
      reasoning: reasoning || preference.reasoning
    )
    preference
  end

  private

  def invalidate_interest_embeddings_cache
    Rails.cache.delete("user_interest_embeddings:#{user_id}")
  end
end
