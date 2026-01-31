class PostBundleAssociation < ApplicationRecord
  belongs_to :post
  belongs_to :content_bundle

  validates :content_bundle_id, uniqueness: { scope: :post_id }
end
