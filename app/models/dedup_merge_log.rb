class DedupMergeLog < ApplicationRecord
  # == Data Documentation ==
  # DedupMergeLog. Records dedup merge/flag decisions for audit trail.
  #
  # == Key Columns ==
  # source_bundle_id: integer. The bundle being merged (loser).
  # target_bundle_id: integer. The bundle being merged into (winner).
  # action: string. "merged" or "flagged".
  # similarity_score: float (nullable). Composite score (70% overlap + 30% cosine).
  # overlap_ratio: float (nullable). Source overlap ratio (0.0 = cosine-only match).
  # cosine_distance: float (nullable). Embedding cosine distance.
  # reason: text (nullable). Human-readable explanation.
  # copied_source_ids: json (nullable). ContentSource IDs copied during merge.
  # common_source_ids: json (nullable). Sources excluded by commonality weighting.
  # confirmation_method: string (nullable). How the match was confirmed:
  #   "source_overlap" = shared sources (deterministic)
  #   "llm_confirmed" = Haiku LLM confirmed same story (cosine-only)
  #   "llm_failed_flagged" = LLM call failed, flagged for admin review.

  belongs_to :source_bundle, class_name: "ContentBundle"
  belongs_to :target_bundle, class_name: "ContentBundle"

  validates :action, presence: true, inclusion: { in: %w[merged flagged] }

  scope :merges, -> { where(action: "merged") }
  scope :flags, -> { where(action: "flagged") }
  scope :recent, ->(days = 30) { where("dedup_merge_logs.created_at > ?", days.days.ago) }
end
