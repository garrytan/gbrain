class BundleMergeCandidate < ApplicationRecord
  # == Data Documentation ==
  # BundleMergeCandidate.
  #
  # == Status Lifecycle ==
  # pending | merged | dismissed
  #
  # == Key Columns ==
  # bundle_merge_group_id: integer.
  # content_bundle_id: integer.
  # similarity_score: float (nullable).
  # status: string.

  belongs_to :bundle_merge_group
  belongs_to :content_bundle

  enum :status, { pending: "pending", merged: "merged", dismissed: "dismissed" }
end
