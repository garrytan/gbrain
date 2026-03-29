class Election < ApplicationRecord
  # == Data Documentation ==
  # Election event (e.g., 2024 General). Groups Races and BallotMeasures.
  #
  # == Key Columns ==
  # date: date (nullable).
  # early_voting_end: date (nullable).
  # early_voting_start: date (nullable).
  # metadata: jsonb (nullable).
  # name: string (nullable).
  # registration_deadline: date (nullable).
  # ca_sos_race_ids: jsonb (nullable).
  # reporting_pct: decimal (nullable).
  # last_synced_at: datetime (nullable).
  # enrichment_status: string (nullable).
  # enrichment_progress: string (nullable).
  # enrichment_started_at: datetime (nullable).
  # candidates_enrichment_total: integer (nullable).
  # candidates_enriched: integer (nullable).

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
