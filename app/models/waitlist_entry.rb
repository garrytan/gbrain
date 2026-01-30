class WaitlistEntry < ApplicationRecord
  EMAIL_REGEX = /\A[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\z/

  validates :email, presence: true,
                    uniqueness: { case_sensitive: false, message: "is already on the waitlist" },
                    format: { with: EMAIL_REGEX, message: "doesn't look like a valid email address" }

  before_validation :normalize_email

  scope :recent, -> { order(created_at: :desc) }

  private

  def normalize_email
    self.email = email&.strip&.downcase
  end
end
