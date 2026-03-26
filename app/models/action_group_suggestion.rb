class ActionGroupSuggestion < ApplicationRecord
  STATUSES = %w[pending approved rejected].freeze

  belongs_to :user

  validates :name, presence: true
  validates :name, uniqueness: { scope: :user_id, message: "you already suggested a group with that name" }
  validates :status, inclusion: { in: STATUSES }

  scope :pending, -> { where(status: "pending") }
  scope :recent, -> { order(created_at: :desc) }
end
