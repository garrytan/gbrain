class Election < ApplicationRecord
  include ElectionPromptable

  has_many :races, dependent: :destroy
  has_many :ballot_measures, dependent: :destroy
  has_many :candidates, through: :races
  has_many :candidacies, through: :races
  has_many :enrichment_runs, dependent: :destroy
  has_many :race_change_alerts, dependent: :destroy

  validates :name, presence: true
  validates :date, presence: true, uniqueness: true

  scope :upcoming, -> { where("date >= ?", Date.current).order(:date) }
  scope :current, -> { upcoming.first }

  def to_s
    "#{name} (#{date.strftime('%B %Y')})"
  end
end
