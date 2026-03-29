# Tracks a batch bio enrichment run for an election's candidates.
#
# State machine (via BatchRunLifecycle):
#   pending → generating → ready_for_review
#                        ↘ failed
#
# Candidacy bio_status:
#   null (legacy, visible) → pending → generating → generated → approved (visible)
#                                                 ↘ failed
#
class EnrichmentRun < ApplicationRecord
  # == Data Documentation ==
  # EnrichmentRun.
  #
  # == Status Lifecycle ==
  # pending | generating | ready_for_review | failed
  #
  # == Key Columns ==
  # election_id: integer.
  # status: string.
  # total_count: integer.
  # generated_count: integer.
  # skipped_count: integer.
  # approved_count: integer.
  # sent_count: integer.
  # generation_started_at: datetime (nullable).
  # generation_completed_at: datetime (nullable).
  # sent_at: datetime (nullable).
  # deleted_at: datetime (nullable).
  # special_instructions: text (nullable).

  include BatchRunLifecycle

  STATUSES = %w[pending generating ready_for_review failed].freeze

  belongs_to :election
  has_many :candidacies, dependent: :nullify

  validates :status, inclusion: { in: STATUSES }
end
