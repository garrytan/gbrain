class Organization < ApplicationRecord
  # == Data Documentation ==
  # External organization (nonprofit, government, business) tracked in the system.
  #
  # == Key Columns ==
  # active: boolean (nullable).
  # bullets: jsonb (NOT NULL, default []). Methodology bullet points shown on
  #   /elections/methodology. Editable via the ChangeSet bridge.
  # core_issues: jsonb (nullable).
  # description: text (nullable).
  # gl_affinity_score: integer (nullable).
  # group_type: string (nullable).
  # membership_url: string (nullable).
  # mission_statement: text (nullable).
  # name: string.
  # policy_positions: jsonb (nullable).
  # profile_embedding: vector (nullable).
  # region: string (nullable).
  # slug: string.
  # url_patterns: jsonb (nullable).
  # voter_guide_urls: jsonb (nullable).
  #   Array of voter guide URL strings. NULL = not tracked. [] = tracked, no guides yet.
  #   Scraped by VoterGuideScraperService to extract endorsement data.
  # website_url: string (nullable).

  GARRYS_LIST_SLUG = "garrys-list".freeze

  has_many :user_organization_matches, dependent: :destroy
  has_many :interested_users, through: :user_organization_matches, source: :user
  has_many :publications, dependent: :nullify
  has_many :content_sources, dependent: :nullify
  has_many :x_accounts, dependent: :nullify
  has_many :social_connections, dependent: :nullify

  has_neighbors :profile_embedding

  REGIONS = %w[sf bay_area la_county california national].freeze
  GROUP_TYPES = %w[advocacy pac nonprofit party_club coalition].freeze

  # Memoizes the org ID to avoid repeated slug lookups while keeping
  # associations fresh (re-fetches record by PK each call).
  def self.garrys_list
    @garrys_list_id ||= find_by(slug: GARRYS_LIST_SLUG)&.id
    return nil unless @garrys_list_id
    find(@garrys_list_id)
  rescue ActiveRecord::RecordNotFound
    @garrys_list_id = nil
    nil
  end

  def self.reset_garrys_list_cache!
    @garrys_list_id = nil
  end

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :region, inclusion: { in: REGIONS }, allow_nil: true
  validates :group_type, inclusion: { in: GROUP_TYPES }, allow_nil: true
  validates :gl_affinity_score, inclusion: { in: -100..100 }

  scope :active, -> { where(active: true) }
  scope :in_region, ->(region) { where(region: region) }
  scope :by_type, ->(type) { where(group_type: type) }
  scope :with_issue, ->(issue) { where("core_issues @> ?", [issue].to_json) }

  # Affinity score scopes
  scope :allies, -> { where("gl_affinity_score >= 0") }
  scope :opposition, -> { where("gl_affinity_score < 0") }
  scope :strong_allies, -> { where("gl_affinity_score >= 75") }
  scope :aligned, -> { where("gl_affinity_score >= 50 AND gl_affinity_score < 75") }
  scope :weak_allies, -> { where("gl_affinity_score >= 25 AND gl_affinity_score < 50") }
  scope :neutral, -> { where("gl_affinity_score >= 0 AND gl_affinity_score < 25") }
  scope :by_affinity, -> { order(gl_affinity_score: :desc) }
  scope :with_voter_guides, -> { where("voter_guide_urls IS NOT NULL AND jsonb_array_length(voter_guide_urls) > 0") }

  before_validation :generate_slug, if: -> { slug.blank? && name.present? }
  after_save :generate_embedding, if: :saved_change_to_description?

  def self.find_similar(query, limit: 5)
    query_embedding = EmbeddingService.embed(query)
    return [] if query_embedding.nil?

    active
      .allies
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
      membership_url: membership_url,
      gl_affinity_score: gl_affinity_score
    }.compact_blank
  end

  def ally?
    gl_affinity_score >= 0
  end

  def opposition?
    gl_affinity_score < 0
  end

  def affinity_classification
    case gl_affinity_score
    when 75..100 then :strong_ally
    when 50..74 then :aligned
    when 25..49 then :weak_ally
    when 0..24 then :neutral
    when -49..-1 then :opposed
    when -100..-50 then :strong_opposition
    end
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
    Rails.logger.error("Failed to generate organization embedding: #{e.message}")
  end
end
