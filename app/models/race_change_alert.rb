class RaceChangeAlert < ApplicationRecord
  # == Data Documentation ==
  # RaceChangeAlert.
  #
  # == Status Lifecycle ==
  # pending | approved | dismissed
  #
  # == Key Columns ==
  # election_id: integer.
  # race_id: integer.
  # candidacy_id: integer (nullable).
  # person_id: integer (nullable).
  # change_type: string.
  # person_name: string.
  # status: string.
  # evidence_summary: text (nullable).
  # source_urls: jsonb (nullable).
  # confidence: string (nullable).
  # detected_at: datetime (nullable).
  # resolved_at: datetime (nullable).

  CHANGE_TYPES = %w[withdrawal new_entry].freeze
  STATUSES = %w[pending approved dismissed].freeze
  CONFIDENCE_LEVELS = %w[high medium low].freeze

  belongs_to :election
  belongs_to :race
  belongs_to :candidacy, optional: true
  belongs_to :person, optional: true

  validates :change_type, presence: true, inclusion: { in: CHANGE_TYPES }
  validates :status, inclusion: { in: STATUSES }
  validates :person_name, presence: true

  scope :pending, -> { where(status: "pending") }
  scope :resolved, -> { where(status: %w[approved dismissed]) }

  def withdrawal?
    change_type == "withdrawal"
  end

  def new_entry?
    change_type == "new_entry"
  end

  # Apply the detected change: withdraw candidacy or import new entry.
  # Called from admin approval flow.
  def apply!
    if withdrawal? && candidacy
      candidacy.update!(withdrew: true, withdrew_date: Date.current)
    elsif new_entry?
      ElectionImportService.import_candidacy(
        race: race,
        name: person_name,
        data_sources: { "exa_news" => { "source_urls" => source_urls, "detected_at" => detected_at&.iso8601 } }
      )
    end
    update!(status: "approved", resolved_at: Time.current)
  end
end
