# frozen_string_literal: true

# Role-based authorization via `permit` declarations.
#
#   class Admin::PostsController < Admin::BaseController
#     permit roles: [:admin]
#     permit roles: [:editor, :admin], except: [:destroy]
#     permit roles: [:author, :editor, :admin], only: [:index, :show, :create]
#   end
#
# Multiple `permit` calls are additive (OR). For a given action,
# the user passes if they match ANY applicable declaration.
#
module Authorizable
  extend ActiveSupport::Concern

  class NotAuthorizedError < StandardError; end

  included do
    rescue_from NotAuthorizedError, with: :deny_access
    class_attribute :permit_declarations, default: []
    before_action :enforce_permits
  end

  class_methods do
    def permit(role: nil, roles: nil, only: nil, except: nil)
      permitted_roles = Array(roles || role).map(&:to_sym)

      self.permit_declarations = permit_declarations + [{
        roles: permitted_roles,
        only: only&.then { |o| Array(o).map(&:to_sym) },
        except: except&.then { |e| Array(e).map(&:to_sym) }
      }]
    end
  end

  private

  def current_newsroom_membership
    @current_newsroom_membership ||= current_user&.newsroom_memberships&.find_by(newsroom: Current.newsroom)
  end

  def enforce_permits
    declarations = self.class.permit_declarations

    # Super admins bypass all checks
    return if current_user&.admin?

    # No declarations = super-admin-only (default-deny)
    raise NotAuthorizedError if declarations.empty?

    raise NotAuthorizedError unless current_newsroom_membership

    action = action_name.to_sym
    role = current_newsroom_membership.role.to_sym

    applicable = declarations.select do |d|
      next false if d[:only] && !d[:only].include?(action)
      next false if d[:except] && d[:except].include?(action)
      true
    end

    # Deny-by-default: if permit declarations exist but none cover this action,
    # the action is not permitted. Prevents new actions from being accidentally open.
    raise NotAuthorizedError if applicable.empty?

    authorized = applicable.any? { |d| d[:roles].include?(role) }
    raise NotAuthorizedError unless authorized
  end

  def deny_access
    redirect_to root_path, alert: "You are not authorized to access this page."
  end

  def require_feature!(name)
    return if Current.newsroom&.outlet&.features&.include?(name.to_s)
    redirect_to admin_root_path, alert: "This feature is not available."
  end
end
