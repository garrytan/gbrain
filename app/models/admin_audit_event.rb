# Tracks security-sensitive admin actions for accountability.
#
# Usage:
#   AdminAuditEvent.log!(action: "impersonate", target: @user)
#   AdminAuditEvent.log!(action: "approve", target: @membership)
#
# Automatically captures admin identity and IP from Current.session.
class AdminAuditEvent < ApplicationRecord
  # == Data Documentation ==
  # Audit trail for admin actions. Tracks target, action, and admin user.
  #
  # == Key Columns ==
  # admin_user_id: integer.
  # target_user_id: integer (nullable).
  # action: string.
  # target_type: string (nullable).
  # target_id: integer (nullable).
  # metadata: jsonb (nullable).
  # ip_address: string (nullable).

  belongs_to :admin_user, class_name: "User"
  belongs_to :target_user, class_name: "User", optional: true

  validates :action, presence: true

  # Log an admin action. Pulls admin and IP from Current.session automatically.
  #
  # action:   String identifier ("impersonate", "block", "approve", etc.)
  # target:   The record being acted on (User, Membership, etc.)
  # metadata: Optional hash of extra context
  def self.log!(action:, target: nil, metadata: {})
    session = Current.session
    raise "AdminAuditEvent.log! requires an active session" unless session&.user

    create!(
      admin_user: session.user,
      action: action,
      target_user: target.is_a?(User) ? target : target&.try(:user),
      target_type: target&.class&.name,
      target_id: target&.id,
      metadata: metadata,
      ip_address: session.ip_address
    )
  end
end
