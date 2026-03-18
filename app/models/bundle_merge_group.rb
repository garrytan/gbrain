class BundleMergeGroup < ApplicationRecord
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
