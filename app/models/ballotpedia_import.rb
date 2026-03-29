# Tracks a Ballotpedia scrape-and-import job.
# Admin pastes URLs → job scrapes + extracts via Haiku → imports elections/races/candidates.
#
# State machine:
#   pending → processing → complete
#              │
#              └── failed
#
# Results JSONB stores per-URL outcomes (races, candidates, errors).
class BallotpediaImport < ApplicationRecord
  # == Data Documentation ==
  # BallotpediaImport.
  #
  # == Status Lifecycle ==
  # pending | processing | complete | failed
  #
  # == Key Columns ==
  # user_id: integer.
  # status: string.
  # urls: text (nullable).
  # results: jsonb.
  # races_created: integer.
  # candidates_created: integer.
  # started_at: datetime (nullable).
  # completed_at: datetime (nullable).
  # duration_ms: integer (nullable).
  # error_message: text (nullable).
  # measures_created: integer.

  belongs_to :user

  STATUSES = %w[pending processing complete failed].freeze

  validates :status, inclusion: { in: STATUSES }
  validates :urls, presence: true

  scope :active, -> { where(status: %w[pending processing]) }
  scope :recent, -> { order(created_at: :desc) }

  def processing!
    update!(status: "processing", started_at: Time.current)
  end

  def complete!
    now = Time.current
    duration = started_at ? ((now - started_at) * 1000).to_i : nil
    update!(
      status: "complete",
      completed_at: now,
      duration_ms: duration
    )
  end

  def failed!(message)
    now = Time.current
    duration = started_at ? ((now - started_at) * 1000).to_i : nil
    update!(
      status: "failed",
      completed_at: now,
      duration_ms: duration,
      error_message: message
    )
  end

  def in_progress?
    status.in?(%w[pending processing])
  end
end
