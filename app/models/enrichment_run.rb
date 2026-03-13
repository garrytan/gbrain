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
  include BatchRunLifecycle

  STATUSES = %w[pending generating ready_for_review failed].freeze

  belongs_to :election
  has_many :candidacies, dependent: :nullify

  validates :status, inclusion: { in: STATUSES }
end
