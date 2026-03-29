class CommentSubscription < ApplicationRecord
  # == Data Documentation ==
  # CommentSubscription.
  #
  # == Key Columns ==
  # user_id: integer.
  # post_id: integer.

  belongs_to :user
  belongs_to :post

  validates :user_id, uniqueness: { scope: :post_id, message: "already subscribed to this post" }

  scope :for_post, ->(post) { where(post: post) }
  scope :excluding_user, ->(user) { where.not(user: user) }
end
