class UserMemory < ApplicationRecord
  # == Data Documentation ==
  # Fact learned about a user during chat. Linked to Channel via channel_id.
  #
  # == Key Columns ==
  # category: string (nullable).
  # channel_id: integer (nullable).
  # confidence: integer (nullable).
  # content: text.
  # embedding: vector (nullable).
  # last_reinforced_at: datetime (nullable).
  # memory_type: string.
  # reinforcement_count: integer (nullable).
  # source_context: text (nullable).
  # superseded: boolean (nullable).
  # superseded_by_id: integer (nullable).
  # user_id: integer.

  belongs_to :user
  belongs_to :channel, optional: true
  belongs_to :superseding_memory, class_name: "UserMemory", foreign_key: :superseded_by_id, optional: true
  has_one :superseded_memory, class_name: "UserMemory", foreign_key: :superseded_by_id

  has_neighbors :embedding

  MEMORY_TYPES = %w[insight preference fact correction].freeze
  CATEGORIES = %w[issue politician group personal behavior voting civic influence product expertise commitment relationship].freeze

  validates :memory_type, presence: true, inclusion: { in: MEMORY_TYPES }
  validates :category, inclusion: { in: CATEGORIES }, allow_nil: true
  validates :content, presence: true
  validates :confidence, numericality: { in: 0..100 }

  scope :active, -> { where(superseded: false) }
  scope :by_type, ->(type) { where(memory_type: type) }
  scope :by_category, ->(category) { where(category: category) }
  scope :high_confidence, -> { where("confidence >= 70") }
  scope :recent, -> { order(last_reinforced_at: :desc) }
  scope :for_channel, ->(channel) { where(channel: channel) }
  scope :with_channels, -> { where.not(channel_id: nil) }

  before_create :set_initial_reinforcement
  after_save :generate_embedding, if: :saved_change_to_content?

  # Commitment Pipeline:
  #   UserMemory(category: "commitment")
  #       └── after_create ──→ FollowUp(priority: 2, expires: 14 days)
  after_create :generate_commitment_follow_up, if: -> { category == "commitment" }

  def self.search_for_user(user, query, limit: 5)
    return [] if query.blank?

    query_embedding = EmbeddingService.embed(query)
    return [] if query_embedding.nil?

    user.memories
      .active
      .nearest_neighbors(:embedding, query_embedding, distance: "cosine")
      .limit(limit)
  end

  def reinforce!(new_confidence: nil)
    new_conf = new_confidence || [confidence + 10, 100].min
    update!(
      confidence: new_conf,
      reinforcement_count: reinforcement_count + 1,
      last_reinforced_at: Time.current
    )
  end

  def supersede_with!(new_content, source_context: nil)
    new_memory = user.memories.create!(
      memory_type: memory_type,
      category: category,
      content: new_content,
      source_context: source_context,
      confidence: [confidence, 60].max
    )

    update!(superseded: true, superseded_by_id: new_memory.id)
    new_memory
  end

  def to_context_string
    confidence_label = case confidence
    when 0..40 then "uncertain"
    when 41..70 then "likely"
    else "confident"
    end

    "[#{confidence_label}] #{content}"
  end

  private

  def set_initial_reinforcement
    self.last_reinforced_at ||= Time.current
  end

  def generate_commitment_follow_up
    user.follow_ups.create!(
      prompt: "You mentioned: #{content}. Did you end up doing that?",
      topic_category: "commitment",
      priority: 2,
      expires_at: 14.days.from_now
    )
  rescue StandardError => e
    Rails.logger.error("Failed to create commitment follow-up: #{e.message}")
  end

  def generate_embedding
    return if content.blank?
    return if Rails.env.test?  # Skip embedding generation in tests

    embedding_vector = EmbeddingService.embed(content)
    update_column(:embedding, embedding_vector) if embedding_vector
  rescue StandardError => e
    Rails.logger.error("Failed to generate memory embedding: #{e.message}")
  end
end
