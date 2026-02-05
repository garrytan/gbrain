class DonationReceipt < ApplicationRecord
  belongs_to :user
  has_one_attached :receipt_file

  STATUSES = %w[pending approved rejected].freeze

  validates :amount_cents, presence: true, numericality: { greater_than: 0 }
  validates :donation_date, presence: true
  validates :organization_name, presence: true
  validates :status, inclusion: { in: STATUSES }
  validates :receipt_file, attached: true, content_type: %w[image/png image/jpeg image/gif application/pdf]

  scope :pending, -> { where(status: "pending") }
  scope :approved, -> { where(status: "approved") }
  scope :rejected, -> { where(status: "rejected") }

  def amount_dollars
    return nil if amount_cents.nil?
    amount_cents / 100.0
  end

  def amount_dollars=(value)
    self.amount_cents = (value.to_f * 100).round
  end

  def pending?
    status == "pending"
  end

  def approved?
    status == "approved"
  end

  def rejected?
    status == "rejected"
  end

  def approve!
    update!(status: "approved")
    update_user_verification_status
  end

  def reject!
    update!(status: "rejected")
  end

  private

  def update_user_verification_status
    total_approved = user.donation_receipts.approved.sum(:amount_cents)
    if total_approved >= 50_000 # $500 in cents
      if user.membership&.approved?
        user.membership.activate!(source: "receipt")
      else
        user.update!(verification_status: "verified")
      end
    end
  end
end
