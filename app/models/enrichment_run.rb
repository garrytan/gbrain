# Tracks batch pipeline runs for elections: bio enrichment, voter guide import,
# and race briefing generation.
#
# State machine (via BatchRunLifecycle):
#   pending → generating → ready_for_review / completed
#                        ↘ failed
#
# run_type determines what the run tracks:
#   "enrichment"          — candidate bio generation (original use case)
#   "voter_guide_import"  — scraping external voter guides for endorsements
#   "race_briefing"       — AI race summary generation
#
# results JSONB stores type-specific output:
#   enrichment:          (uses generated_count/skipped_count columns instead)
#   voter_guide_import:  {imported: N, unmatched: N, unmatched_names: [...], errors: [...]}
#   race_briefing:       {generated: N, skipped: N, errors: [...]}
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
  # run_type: string (default "enrichment").
  # status: string.
  # total_count: integer.
  # generated_count: integer.
  # skipped_count: integer.
  # approved_count: integer.
  # sent_count: integer.
  # results: jsonb (default {}).
  # generation_started_at: datetime (nullable).
  # generation_completed_at: datetime (nullable).
  # sent_at: datetime (nullable).
  # deleted_at: datetime (nullable).
  # special_instructions: text (nullable).

  include BatchRunLifecycle

  RUN_TYPES = %w[enrichment voter_guide_import race_briefing].freeze
  STATUSES = %w[pending generating ready_for_review failed].freeze

  belongs_to :election
  has_many :candidacies, dependent: :nullify

  validates :status, inclusion: { in: STATUSES }
  validates :run_type, inclusion: { in: RUN_TYPES }, allow_nil: true

  scope :voter_guide_imports, -> { where(run_type: "voter_guide_import") }
  scope :race_briefings, -> { where(run_type: "race_briefing") }
  scope :enrichments, -> { where(run_type: ["enrichment", nil]) }
end
