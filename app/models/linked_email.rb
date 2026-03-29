class LinkedEmail < ApplicationRecord
  # == Data Documentation ==
  # Additional email addresses linked to a user account.
  #
  # == Key Columns ==
  # user_id: integer.
  # email: string.
  # provider: string (nullable).
  # uid: string (nullable).
  # verified_at: datetime (nullable).
  # source: string.

  SOURCES = %w[manual google_oauth admin_merge primary_swap].freeze

  belongs_to :user

  normalizes :email, with: ->(e) { e.strip.downcase }

  validates :email, presence: true, uniqueness: true, format: { with: URI::MailTo::EMAIL_REGEXP }
  validates :source, presence: true, inclusion: { in: SOURCES }
  validate :email_not_on_any_user

  scope :verified, -> { where.not(verified_at: nil) }
  scope :pending, -> { where(verified_at: nil) }
  scope :with_oauth, -> { where.not(provider: nil) }

  generates_token_for :email_verification, expires_in: 24.hours

  def verified? = verified_at.present?

  def verify!
    update!(verified_at: Time.current)
  end

  private

  def email_not_on_any_user
    return if email.blank?

    existing_user = User.find_by(email_address: email)
    if existing_user && existing_user.id != user_id
      errors.add(:email, "is already associated with another account")
    end
  end
end
