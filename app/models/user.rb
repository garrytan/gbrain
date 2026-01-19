class User < ApplicationRecord
  has_secure_password validations: false

  has_many :sessions, dependent: :destroy
  has_many :posts, foreign_key: :author_id, dependent: :destroy
  has_many :comments, dependent: :destroy
  has_many :donation_receipts, dependent: :destroy

  normalizes :email_address, with: ->(e) { e.strip.downcase }

  validates :email_address, presence: true, uniqueness: true, format: { with: URI::MailTo::EMAIL_REGEXP }
  validates :password, presence: true, length: { minimum: 8 }, if: :password_required?
  validates :name, presence: true, on: :update, if: -> { name.present? || verification_status != "unverified" }

  VERIFICATION_STATUSES = %w[unverified pending_review verified].freeze
  validates :verification_status, inclusion: { in: VERIFICATION_STATUSES }

  scope :admins, -> { where(admin: true) }
  scope :verified, -> { where(verification_status: "verified") }
  scope :pending_review, -> { where(verification_status: "pending_review") }

  def verified?
    verification_status == "verified"
  end

  def pending_review?
    verification_status == "pending_review"
  end

  def admin?
    admin
  end

  def self.find_or_create_from_oauth(auth_hash)
    user = find_by(provider: auth_hash[:provider], uid: auth_hash[:uid])
    return user if user

    user = find_by(email_address: auth_hash[:email])
    if user
      user.update!(provider: auth_hash[:provider], uid: auth_hash[:uid])
      return user
    end

    create!(
      email_address: auth_hash[:email],
      name: auth_hash[:name],
      provider: auth_hash[:provider],
      uid: auth_hash[:uid],
      password: SecureRandom.hex(32)
    )
  end

  private

  def password_required?
    provider.blank? && (new_record? || password_digest_changed?)
  end

  def password_digest_changed?
    saved_change_to_password_digest? || password_digest.blank?
  end
end
