class PoliticalGroup < ApplicationRecord
  has_many :user_group_matches, dependent: :destroy
  has_many :interested_users, through: :user_group_matches, source: :user

  has_neighbors :profile_embedding

  REGIONS = %w[sf bay_area california national].freeze
  GROUP_TYPES = %w[advocacy pac nonprofit party_club coalition].freeze

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :region, inclusion: { in: REGIONS }, allow_nil: true
  validates :group_type, inclusion: { in: GROUP_TYPES }, allow_nil: true

  scope :active, -> { where(active: true) }
  scope :in_region, ->(region) { where(region: region) }
  scope :by_type, ->(type) { where(group_type: type) }
  scope :with_issue, ->(issue) { where("core_issues @> ?", [issue].to_json) }

  before_validation :generate_slug, if: -> { slug.blank? && name.present? }
  after_save :generate_embedding, if: :saved_change_to_description?

  def self.find_similar(query, limit: 5)
    query_embedding = EmbeddingService.embed(query)
    return [] if query_embedding.nil?

    active
      .nearest_neighbors(:profile_embedding, query_embedding, distance: "cosine")
      .limit(limit)
  end

  def profile_text
    parts = [name]
    parts << mission_statement if mission_statement.present?
    parts << description if description.present?
    parts << "Core issues: #{core_issues.join(', ')}" if core_issues.present?

    if policy_positions.present?
      positions = policy_positions.map { |issue, stance| "#{issue}: #{stance}" }
      parts << "Positions: #{positions.join('; ')}"
    end

    parts.join(". ")
  end

  def to_recommendation_hash
    {
      id: id,
      name: name,
      description: description,
      mission_statement: mission_statement,
      core_issues: core_issues,
      region: region,
      group_type: group_type,
      website_url: website_url,
      membership_url: membership_url
    }.compact_blank
  end

  private

  def generate_slug
    self.slug = name.parameterize
  end

  def generate_embedding
    return if profile_text.blank?

    embedding_vector = EmbeddingService.embed(profile_text)
    update_column(:profile_embedding, embedding_vector) if embedding_vector
  rescue StandardError => e
    Rails.logger.error("Failed to generate group embedding: #{e.message}")
  end
end
