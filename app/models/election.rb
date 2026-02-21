class Election < ApplicationRecord
  include ElectionPromptable

  belongs_to :jurisdiction_record, class_name: "Jurisdiction", foreign_key: :jurisdiction_id, optional: true
  has_many :races, dependent: :destroy
  has_many :ballot_measures, dependent: :destroy
  has_many :candidates, through: :races
  has_many :candidacies, through: :races

  validates :name, presence: true
  validates :date, presence: true
  validates :jurisdiction, presence: true

  ELECTION_TYPES = %w[general primary special runoff recall].freeze
  validates :election_type, inclusion: { in: ELECTION_TYPES }, allow_nil: true

  scope :upcoming, -> { where("date >= ?", Date.current).order(:date) }
  scope :current, -> { upcoming.first }

  def to_s
    "#{name} (#{date.strftime('%B %Y')})"
  end
end
