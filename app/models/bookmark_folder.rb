class BookmarkFolder < ApplicationRecord
  # == Data Documentation ==
  # BookmarkFolder.
  #
  # == Key Columns ==
  # name: string.
  # created_by_id: integer.

  belongs_to :created_by, class_name: "User"
  has_many :post_notes, dependent: :nullify
  has_many :bookmark_folder_notifiers, dependent: :destroy
  has_many :notifiers, through: :bookmark_folder_notifiers, source: :user

  validates :name, presence: true, uniqueness: true
end
