class DedupMergeLog < ApplicationRecord
  # == Data Documentation ==
  # DedupMergeLog.
  #
  # == Key Columns ==
  # source_bundle_id: integer.
  # target_bundle_id: integer.
  # action: string.
  # similarity_score: float (nullable).
  # overlap_ratio: float (nullable).
  # cosine_distance: float (nullable).
  # reason: text (nullable).
  # copied_source_ids: json (nullable).
  # common_source_ids: json (nullable).

  belongs_to :source_bundle, class_name: "ContentBundle"
  belongs_to :target_bundle, class_name: "ContentBundle"

  validates :action, presence: true, inclusion: { in: %w[merged flagged] }

  scope :merges, -> { where(action: "merged") }
  scope :flags, -> { where(action: "flagged") }
  scope :recent, ->(days = 30) { where("dedup_merge_logs.created_at > ?", days.days.ago) }
end
