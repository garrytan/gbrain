class RetentionSnapshot < ApplicationRecord
  validates :week_start, presence: true, uniqueness: true
  validates :wau_count, numericality: { greater_than_or_equal_to: 0 }

  scope :recent, ->(n = 12) { order(week_start: :desc).limit(n) }
end
