class BallotMeasure < ApplicationRecord
  belongs_to :election
  belongs_to :jurisdiction, optional: true

  enum :gl_position, { no_position: 0, yes: 1, no: 2 }, prefix: true

  MEASURE_TYPES = %w[constitutional_amendment bond tax charter_amendment ordinance initiative referendum].freeze
  validates :measure_type, inclusion: { in: MEASURE_TYPES }, allow_nil: true

  PLACED_BY = %w[legislature initiative referendum supervisors].freeze
  validates :placed_by, inclusion: { in: PLACED_BY }, allow_nil: true

  RESULTS = %w[passed failed pending].freeze
  validates :result, inclusion: { in: RESULTS }, allow_nil: true

  validates :identifier, presence: true
  validates :title, presence: true

  scope :by_identifier, -> { order(:identifier) }
  scope :passed, -> { where(result: "passed") }
  scope :failed, -> { where(result: "failed") }
  scope :pending, -> { where(result: "pending") }

  def to_s
    "#{identifier}: #{title}"
  end

  def summary_for_chat
    parts = ["#{identifier}: #{title}"]
    parts << "Garry's List Position: #{gl_position_label}"
    parts << "Reasoning: #{gl_reasoning}" if gl_reasoning.present?
    parts << "Plain English: #{plain_english_summary}" if plain_english_summary.present?
    parts.join("\n")
  end

  def gl_position_label
    case gl_position
    when "yes" then "YES"
    when "no" then "NO"
    else "No Position"
    end
  end
end
