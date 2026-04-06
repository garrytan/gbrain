class Office < ApplicationRecord
  # == Data Documentation ==
  # Office.
  #
  # == Key Columns ==
  # district_count: integer (nullable).
  # is_districted: boolean (nullable).
  # jurisdiction_id: integer.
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

  belongs_to :jurisdiction
  has_many :races, dependent: :destroy
  has_many :incumbents, dependent: :destroy
  has_many :meetings

  validates :title, presence: true
  validates :title, uniqueness: { scope: :jurisdiction_id }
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

  def full_title
    "#{jurisdiction.name} #{title}"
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
    prefix = jurisdiction&.code&.sub("ca_", "") || ""
    base_slug = "#{prefix}-#{title}".parameterize
    self.slug = base_slug
    counter = 1
    while Office.exists?(slug: slug)
      self.slug = "#{base_slug}-#{counter}"
      counter += 1
    end
  end
end
