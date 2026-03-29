class PostBundleAssociation < ApplicationRecord
  # == Data Documentation ==
  # PostBundleAssociation.
  #
  # == Key Columns ==
  # post_id: integer.
  # content_bundle_id: integer.

  belongs_to :post
  belongs_to :content_bundle

  validates :content_bundle_id, uniqueness: { scope: :post_id }
end
