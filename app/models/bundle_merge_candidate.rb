class BundleMergeCandidate < ApplicationRecord
  belongs_to :bundle_merge_group
  belongs_to :content_bundle

  enum :status, { pending: "pending", merged: "merged", dismissed: "dismissed" }
end
