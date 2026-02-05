class Membership < ApplicationRecord
  belongs_to :user

  STATUSES = %w[applied approved active expired rejected].freeze
  TYPES = %w[standard lifetime].freeze

  validates :status, inclusion: { in: STATUSES }
  validates :membership_type, inclusion: { in: TYPES }
  validates :why_join, length: { minimum: 200 }, on: :create
  validates :location, :civic_issues, :civic_engagement, :why_join, presence: true, on: :create

  scope :applied, -> { where(status: "applied") }
  scope :approved, -> { where(status: "approved") }
  scope :active, -> { where(status: "active") }
  scope :rejected, -> { where(status: "rejected") }
  scope :expired, -> { where(status: "expired") }
  scope :lifetime, -> { where(membership_type: "lifetime") }

  def active?() = status == "active"
  def lifetime?() = membership_type == "lifetime"
  def approved?() = status == "approved"
  def applied?() = status == "applied"
  def rejected?() = status == "rejected"
  def expired?() = status == "expired"

  def approve!
    update!(status: "approved", approved_at: Time.current)
  end

  def reject!
    update!(status: "rejected", rejected_at: Time.current)
  end

  def activate!(source:)
    update!(
      status: "active",
      activation_source: source,
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    user.update!(verification_status: "verified")
  end

  def grant_lifetime!
    update!(
      status: "active",
      membership_type: "lifetime",
      activation_source: "admin",
      activated_at: Time.current,
      approved_at: approved_at || Time.current,
      expires_at: nil
    )
    user.update!(verification_status: "verified")
  end
end
