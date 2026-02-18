class Office < ApplicationRecord
  belongs_to :jurisdiction
  has_many :races, dependent: :destroy
  has_many :incumbents, dependent: :destroy

  validates :title, presence: true
  validates :title, uniqueness: { scope: :jurisdiction_id }
  validates :slug, presence: true, uniqueness: true

  before_validation :generate_slug

  LEVELS = %w[federal state county municipal regional judicial].freeze
  validates :level, inclusion: { in: LEVELS }, allow_nil: true

  VOTING_METHODS = %w[ranked_choice plurality top_two runoff electoral_college].freeze
  validates :voting_method, inclusion: { in: VOTING_METHODS }, allow_nil: true

  scope :districted, -> { where(is_districted: true) }
  scope :at_large, -> { where(is_districted: false) }
  scope :by_level, ->(level) { where(level: level) }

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
