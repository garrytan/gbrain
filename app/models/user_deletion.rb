class UserDeletion < ApplicationRecord
  # == Data Documentation ==
  # Audit record for account deletion. Tracks who deleted, when, and why.
  #
  # == Key Columns ==
  # email_hash: string.
  # reason: string.
  # deleted_by_id: integer (nullable).

  REASONS = %w[user_request ccpa_request admin_cleanup].freeze

  belongs_to :deleted_by, class_name: "User", optional: true

  validates :email_hash, presence: true
  validates :reason, presence: true, inclusion: { in: REASONS }

  def self.hash_email(email)
    Digest::SHA256.hexdigest(email.to_s.strip.downcase)
  end
end
