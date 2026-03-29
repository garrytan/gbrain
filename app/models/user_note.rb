class UserNote < ApplicationRecord
  # == Data Documentation ==
  # Admin note on a user. Includes rating (1-5) for admin_rating computation.
  #
  # == Key Columns ==
  # user_id: integer.
  # author_id: integer (nullable).
  # body: text.
  # rating: integer (nullable).

  belongs_to :user
  belongs_to :author, class_name: "User"

  validates :body, presence: true, length: { maximum: 5000 }
  validates :rating, inclusion: { in: 1..5 }, allow_nil: true

  scope :newest_first, -> { order(created_at: :desc) }
  scope :rated, -> { where.not(rating: nil) }
end
