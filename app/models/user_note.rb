class UserNote < ApplicationRecord
  belongs_to :user
  belongs_to :author, class_name: "User"

  validates :body, presence: true, length: { maximum: 5000 }
  validates :rating, inclusion: { in: 1..5 }, allow_nil: true

  scope :newest_first, -> { order(created_at: :desc) }
  scope :rated, -> { where.not(rating: nil) }
end
