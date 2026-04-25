class PostAuthor < ApplicationRecord
  # == Data Documentation ==
  # PostAuthor.
  #
  # == Key Columns ==
  # post_id: integer.
  # user_id: integer.
  # position: integer.

  belongs_to :post
  belongs_to :user

  validates :post_id, uniqueness: { scope: :user_id }
  validates :position, numericality: { greater_than_or_equal_to: 0 }

  scope :ordered, -> { order(:position) }

  after_commit :invalidate_post_caches

  private

  def invalidate_post_caches
    Outlets::PageCache.invalidate_listings(:homepage, :feed)
    Outlets::PageCache.invalidate_post_show(post&.slug, post&.newsroom&.outlet_module)
  rescue => e
    Rails.logger.error("PostAuthor#invalidate_post_caches failed: #{e.message}")
  end
end
