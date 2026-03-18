class DedupMergeLog < ApplicationRecord
  belongs_to :source_bundle, class_name: "ContentBundle"
  belongs_to :target_bundle, class_name: "ContentBundle"

  validates :action, presence: true, inclusion: { in: %w[merged flagged] }

  scope :merges, -> { where(action: "merged") }
  scope :flags, -> { where(action: "flagged") }
  scope :recent, ->(days = 30) { where("dedup_merge_logs.created_at > ?", days.days.ago) }
end
