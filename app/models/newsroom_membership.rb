# frozen_string_literal: true

# Scoped role for a user within a newsroom.
#
#   ┌──────────┐       ┌─────────────────────┐       ┌──────────┐
#   │   User   │──────▶│ NewsroomMembership   │◀──────│ Newsroom │
#   └──────────┘       │  role: owner/editor/ │       └──────────┘
#                      │        author/       │
#                      │        contributor   │
#                      └─────────────────────┘
#
# Roles are hierarchical: owner > editor > author > contributor.
# System admins (user.admin?) bypass role checks entirely.
#
class NewsroomMembership < ApplicationRecord
  HIERARCHY = %w[owner editor author contributor].freeze

  belongs_to :user
  belongs_to :newsroom

  enum :role, HIERARCHY.index_by(&:itself)

  validates :role, presence: true
  validates :user_id, uniqueness: { scope: :newsroom_id }

  before_destroy :ensure_at_least_one_owner_remains

  def role_at_least?(minimum_role)
    idx = HIERARCHY.index(role)
    min_idx = HIERARCHY.index(minimum_role.to_s)
    return false unless idx && min_idx
    idx <= min_idx
  end

  private

  def ensure_at_least_one_owner_remains
    if owner? && newsroom.newsroom_memberships.owner.count <= 1
      errors.add(:base, "Newsroom must have at least one owner")
      throw :abort
    end
  end
end
