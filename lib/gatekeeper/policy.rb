# frozen_string_literal: true

class Gatekeeper::Policy
  ROLES = %i[contributor author editor owner].freeze

  attr_reader :user, :newsroom

  def initialize(user:, newsroom:)
    @user = user
    @newsroom = newsroom
  end

  def read   = action(:contributor)
  def write  = action(:author)
  def manage = action(:editor)
  def admin  = action(:owner)

  def scope
    raise NotImplementedError, "#{self.class} must implement #scope"
  end

  def enabled? = true

  private

  def action(minimum_role)
    return denied unless enabled?
    authorized = permitted?(minimum_role)
    Gatekeeper::Action.new(
      authorized: authorized,
      scope: authorized ? scope : scope.none
    )
  end

  def denied
    Gatekeeper::Action.new(authorized: false, scope: scope.none)
  end

  def feature_enabled?(name)
    features = newsroom&.outlet&.features
    return true unless features
    features.include?(name.to_s)
  end

  def membership
    return @membership if defined?(@membership)
    @membership = user&.newsroom_memberships&.find_by(newsroom: newsroom)
  end

  def system_admin? = user&.admin? || false

  def permitted?(minimum_role)
    system_admin? || (membership&.role_at_least?(minimum_role) || false)
  end
end
