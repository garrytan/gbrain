class Office < ApplicationRecord
  belongs_to :jurisdiction
  has_many :races, dependent: :destroy
  has_many :incumbents, dependent: :destroy

  validates :title, presence: true
  validates :title, uniqueness: { scope: :jurisdiction_id }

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

  def full_title
    "#{jurisdiction.name} #{title}"
  end
end
