class LinkedEmail < ApplicationRecord
  # == Data Documentation ==
  # Additional email addresses linked to a user account.
  #
  # == Key Columns ==
  # user_id: integer.
  # email: string.
  # canonical_email: string.
  # provider: string (nullable).
  # uid: string (nullable).
  # verified_at: datetime (nullable).
  # source: string.

  SOURCES = %w[manual google_oauth admin_merge primary_swap].freeze

  belongs_to :user

  normalizes :email, with: ->(e) { e.strip.downcase }
  normalizes :canonical_email, with: ->(e) { e.strip.downcase }

  before_validation :set_canonical_email

  validates :email, presence: true, uniqueness: true, format: { with: URI::MailTo::EMAIL_REGEXP }
  validates :canonical_email, presence: true, uniqueness: true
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

  def set_canonical_email
    self.canonical_email = User.canonicalize_email(email)
  end

  def email_not_on_any_user
    return if email.blank?
    canonical = User.canonicalize_email(email)

    # Exact email check
    existing_user = User.find_by(email_address: email)
    if existing_user && existing_user.id != user_id
      errors.add(:email, "is already associated with another account")
      return
    end

    # Canonical email check — catches plus/dot variants
    canonical_user = User.find_by(canonical_email: canonical)
    if canonical_user && canonical_user.id != user_id
      errors.add(:email, "is too similar to an email already associated with another account")
    end
  end
end
