class TeamMember < ApplicationRecord
  # == Data Documentation ==
  # TeamMember.
  #
  # == Key Columns ==
  # bio: text (nullable).
  # display_order: integer.
  # name: string.
  # title: string.

  has_one_attached :photo

  validates :name, presence: true
  validates :title, presence: true
  validates :photo, content_type: %w[image/png image/jpeg image/gif image/webp]

  scope :ordered, -> { order(display_order: :asc) }
end
