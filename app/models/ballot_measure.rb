class BallotMeasure < ApplicationRecord
  belongs_to :election
  belongs_to :jurisdiction, optional: true

  enum :gl_position, { no_position: 0, yes: 1, no: 2 }, prefix: true

  MEASURE_TYPES = %w[constitutional_amendment bond tax charter_amendment ordinance initiative referendum].freeze
  validates :measure_type, inclusion: { in: MEASURE_TYPES }, allow_nil: true

  STATUSES = %w[gathering_signatures qualified on_ballot withdrawn failed_to_qualify].freeze
  validates :status, inclusion: { in: STATUSES }, allow_nil: true

  PLACED_BY = %w[legislature initiative referendum supervisors].freeze
  validates :placed_by, inclusion: { in: PLACED_BY }, allow_nil: true

  RESULTS = %w[passed failed pending].freeze
  validates :result, inclusion: { in: RESULTS }, allow_nil: true

  validates :identifier, presence: true
  validates :title, presence: true

  scope :verified, -> { where(verified: true) }
  scope :pending_review, -> { where(verified: false) }
  scope :by_identifier, -> { order(:identifier) }
  scope :passed, -> { where(result: "passed") }
  scope :failed, -> { where(result: "failed") }
  scope :pending, -> { where(result: "pending") }

  # Returns measures relevant to a user's ballot.
  # Matches user's district keys against measure's scope_key/scope_value.
  # Measures with no scope (scope_key=nil) show to everyone.
  def self.for_user_ballot(election, user_or_districts = nil)
    measures = election.ballot_measures.verified.by_identifier

    districts = case user_or_districts
    when Hash then user_or_districts.compact_blank
    when ->(u) { u.respond_to?(:districts) }
      user_or_districts.districts&.compact_blank
    else nil
    end

    return measures unless districts.present?

    unscoped = measures.where(scope_key: nil)
    scoped = districts.filter_map { |key, value|
      next if value.blank?
      measures.where(scope_key: key, scope_value: value.to_s.upcase)
    }.reduce { |combined, scope| combined.or(scope) }

    scoped ? unscoped.or(scoped) : measures
  end

  def display_identifier
    identifier == title ? nil : identifier
  end

  def to_s
    display_identifier ? "#{identifier}: #{title}" : title
  end

  def summary_for_chat
    parts = [to_s]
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
