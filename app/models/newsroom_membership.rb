# frozen_string_literal: true

# Scoped role for a user within a newsroom.
#
#   ┌──────────┐       ┌─────────────────────┐       ┌──────────┐
#   │   User   │──────▶│ NewsroomMembership   │◀──────│ Newsroom │
#   └──────────┘       │  role: admin/editor/ │       └──────────┘
#                      │        author        │
#                      └─────────────────────┘
#
# Roles: admin (full newsroom access), editor (all content),
# author (own content only).
# System admins (user.admin?) bypass role checks entirely.
#
class NewsroomMembership < ApplicationRecord
  # == Data Documentation ==
  # Join table linking User to Newsroom with role.
  #
  # == Key Columns ==
  # user_id: integer.
  # newsroom_id: integer.
  # role: string.

  ROLES = %w[admin editor author].freeze

  belongs_to :user
  belongs_to :newsroom

  enum :role, ROLES.index_by(&:itself)

  validates :role, presence: true
  validates :user_id, uniqueness: { scope: :newsroom_id }

  before_destroy :ensure_at_least_one_admin_remains

  private

  def ensure_at_least_one_admin_remains
    if admin? && newsroom.newsroom_memberships.admin.count <= 1
      errors.add(:base, "Newsroom must have at least one admin")
      throw :abort
    end
  end
end
