class BookmarkFolder < ApplicationRecord
  belongs_to :notify_user, class_name: "User", optional: true
  belongs_to :created_by, class_name: "User"
  has_many :post_notes, dependent: :nullify

  validates :name, presence: true, uniqueness: true
end
