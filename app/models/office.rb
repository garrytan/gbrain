class Office < ApplicationRecord
  # == Data Documentation ==
  # Office.
  #
  # == Key Columns ==
  # district_count: integer (nullable).
  # is_districted: boolean (nullable).
  # jurisdiction_id: integer (DEPRECATED — use ocd_id instead).
  # ocd_id: string. OCD division ID for this office's jurisdiction.
  # level: string (nullable).
  # meeting_ingestion_sources: jsonb. Config for automated meeting document sync.
  #   { "transcript" => { "type" => "granicus", "view_id" => 10, "base_url" => "https://sanfrancisco.granicus.com" },
  #     "schedule" => { "meeting_day" => "tuesday", "agenda_lead_days" => 2, "transcript_lag_days" => 1 } }
  # metadata: jsonb (nullable).
  # nonpartisan: boolean (nullable).
  # term_limit: integer (nullable).
  # term_years: integer (nullable).
  # title: string.
  # voting_method: string (nullable).
  # slug: string (nullable).
  # district_type: string (nullable).
  # needs_classification: boolean.

  belongs_to :jurisdiction, optional: true # DEPRECATED — transitional, will be removed
  has_many :races, dependent: :destroy
  has_many :incumbents, dependent: :destroy
  has_many :meetings

  validates :title, presence: true
  validates :title, uniqueness: { scope: :ocd_id, conditions: -> { where.not(ocd_id: nil) } }
  validates :title, uniqueness: { scope: :jurisdiction_id, conditions: -> { where(ocd_id: nil) } }
  validates :slug, presence: true, uniqueness: true

  before_validation :generate_slug

  LEVELS = %w[federal state county municipal regional judicial].freeze
  validates :level, inclusion: { in: LEVELS }, allow_nil: true

  VOTING_METHODS = %w[ranked_choice plurality top_two runoff electoral_college].freeze
  validates :voting_method, inclusion: { in: VOTING_METHODS }, allow_nil: true

  DISTRICT_TYPES = %w[supervisor assembly senate congressional bart citywide school_board dccc].freeze
  validates :district_type, inclusion: { in: DISTRICT_TYPES }, allow_nil: true

  scope :districted, -> { where(is_districted: true) }
  scope :at_large, -> { where(is_districted: false) }
  scope :by_level, ->(level) { where(level: level) }
  scope :needs_classification, -> { where(needs_classification: true) }

  def to_s
    title
  end

  def to_param
    slug
  end

  def jurisdiction_display
    OcdIdBuilder.jurisdiction_name_from_ocd_id(ocd_id)
  end

  def full_title
    jname = jurisdiction_display || jurisdiction&.name || "Unknown"
    "#{jname} #{title}"
  end

  def next_race(election = nil)
    election ||= Election.upcoming.first
    return nil unless election
    races.where(election: election).first
  end

  def current_incumbents
    incumbents.current.includes(:person, :district)
  end

  private

  def generate_slug
    return if slug.present?
    # Derive prefix from OCD ID (e.g. ".../place:san_francisco" → "san-francisco")
    # Fall back to jurisdiction code for backward compat during transition
    prefix = if ocd_id.present?
      # Extract place/county segment for prefix (not the district segment)
      # ".../county:san_mateo/council_district:1" → "san-mateo"
      # ".../place:san_francisco" → "san-francisco"
      parts = ocd_id.split("/")
      locality = parts.find { |p| p.start_with?("place:") || p.start_with?("county:") }
      (locality || parts.last).to_s.split(":").last.to_s.tr("_", "-")
    else
      jurisdiction&.code&.sub("ca_", "") || ""
    end
    base_slug = "#{prefix}-#{title}".parameterize
    self.slug = base_slug
    counter = 1
    while Office.exists?(slug: slug)
      self.slug = "#{base_slug}-#{counter}"
      counter += 1
    end
  end
end
