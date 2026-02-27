class UserNote < ApplicationRecord
  belongs_to :user
  belongs_to :author, class_name: "User"

  validates :body, presence: true, length: { maximum: 5000 }

  scope :newest_first, -> { order(created_at: :desc) }
end
