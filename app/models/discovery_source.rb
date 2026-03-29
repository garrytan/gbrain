class DiscoverySource < ApplicationRecord
  # == Data Documentation ==
  # DiscoverySource.
  #
  # == Status Lifecycle ==
  # active | inactive | error
  #
  # == Key Columns ==
  # url: string.
  # source_type: string.
  # state: string (nullable).
  # last_checked_at: datetime (nullable).
  # status: string (nullable).
  # metadata: jsonb (nullable).

  RECHECK_INTERVAL = 3.days

  SOURCE_TYPES = %w[ballotpedia vote_smart sf_soda ca_sos].freeze
  STATUSES = %w[active inactive error].freeze

  validates :url, presence: true, uniqueness: true
  validates :source_type, presence: true, inclusion: { in: SOURCE_TYPES }
  validates :status, inclusion: { in: STATUSES }

  scope :active, -> { where(status: "active") }
  scope :due_for_check, -> { where("last_checked_at IS NULL OR last_checked_at < ?", RECHECK_INTERVAL.ago) }

  def checked!(metadata_updates = {})
    update!(
      last_checked_at: Time.current,
      metadata: metadata.merge(metadata_updates)
    )
  end

  def error!(message)
    update!(
      status: "error",
      last_checked_at: Time.current,
      metadata: metadata.merge("last_error" => message, "error_at" => Time.current.iso8601)
    )
  end
end
