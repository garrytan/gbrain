class BundleMergeGroup < ApplicationRecord
  # == Data Documentation ==
  # BundleMergeGroup.
  #
  # == Status Lifecycle ==
  # pending | merged | dismissed
  #
  # == Key Columns ==
  # anchor_post_id: integer.
  # status: string.
  # similarity_score: float (nullable).
  # merged_at: datetime (nullable).
  # merged_by_id: integer (nullable).
  # dismissed_at: datetime (nullable).
  # dismissed_by_id: integer (nullable).

  belongs_to :anchor_post, class_name: "Post"
  belongs_to :merged_by, class_name: "User", optional: true
  belongs_to :dismissed_by, class_name: "User", optional: true
  has_many :bundle_merge_candidates, dependent: :destroy
  has_many :content_bundles, through: :bundle_merge_candidates

  enum :status, { pending: "pending", merged: "merged", dismissed: "dismissed" }

  scope :with_candidates, -> { joins(:bundle_merge_candidates).distinct }

  def dismiss!(by:)
    update!(status: :dismissed, dismissed_at: Time.current, dismissed_by: by)
  end
end
