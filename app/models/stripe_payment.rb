class StripePayment < ApplicationRecord
  belongs_to :user

  STATUSES = %w[pending completed failed].freeze

  validates :stripe_session_id, presence: true, uniqueness: true
  validates :amount_cents, presence: true, numericality: { greater_than: 0 }
  validates :status, inclusion: { in: STATUSES }

  scope :completed, -> { where(status: "completed") }
  scope :pending, -> { where(status: "pending") }

  def completed?
    status == "completed"
  end

  def amount_dollars
    amount_cents / 100.0
  end
end
