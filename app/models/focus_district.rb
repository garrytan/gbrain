class FocusDistrict < ApplicationRecord
  validates :name, presence: true

  scope :active, -> { where(active: true) }
  scope :ordered, -> { order(display_order: :asc) }
end
