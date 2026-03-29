class ArticleView < ApplicationRecord
  # == Data Documentation ==
  # ArticleView.
  #
  # == Key Columns ==
  # user_id: integer.
  # post_id: integer.
  # duration_seconds: integer (nullable).
  # visited_at: datetime.

  belongs_to :user
  belongs_to :post

  validates :visited_at, presence: true
  validates :duration_seconds, numericality: { greater_than_or_equal_to: 0, less_than_or_equal_to: 1800 }

  scope :recent, ->(days = 7) { where(visited_at: days.days.ago..) }
  scope :for_post, ->(post) { where(post: post) }
  scope :for_user, ->(user) { where(user: user) }
  scope :engaged, -> { where("duration_seconds >= ?", 30) }
  scope :fully_read, -> { where("duration_seconds >= ?", 60) }
end
