# frozen_string_literal: true

# Base class for newsroom-scoped authorization.
#
# Each subclass represents one domain (posts, memberships, elections, etc.)
# and answers three questions:
#
#   1. enabled?  — does this newsroom have the feature at all?
#   2. <action>? — can this user perform this action?
#   3. scope     — which records can this user see?
#
# System admins (user.admin?) bypass role checks entirely but still
# go through newsroom scoping — they see the newsroom's records, not all records.
#
#   auth = PostsAuthorization.new(user, newsroom)
#   auth.create?  # => true/false
#   auth.scope    # => Post.where(newsroom: newsroom)
#
class BaseAuthorization
  attr_reader :user, :newsroom

  def initialize(user:, newsroom:)
    @user = user
    @newsroom = newsroom
  end

  def enabled? = true

  private

  def system_admin? = user&.admin?

  def membership
    return @membership if defined?(@membership)
    @membership = user&.newsroom_memberships&.find_by(newsroom: newsroom)
  end

  def role_at_least?(minimum_role)
    system_admin? || (membership&.role_at_least?(minimum_role) || false)
  end

  def feature_enabled?(name)
    features = newsroom&.outlet&.features
    return true unless features
    features.include?(name.to_s)
  end
end
