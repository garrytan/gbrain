class UserNote < ApplicationRecord
  belongs_to :user
  belongs_to :author, class_name: "User"

  validates :body, presence: true

  scope :newest_first, -> { order(created_at: :desc) }
end
