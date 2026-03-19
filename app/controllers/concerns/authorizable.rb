# frozen_string_literal: true

# Provides role-based authorization via Gatekeeper.
#
#   class Admin::PostsController < Admin::BaseController
#     authorize :admin
#     authorize :editor, except: [:destroy]
#     authorize :author, only: [:index, :show, :create]
#   end
#
# Multiple `authorize` calls are additive (OR). For a given action,
# the user passes if they match ANY applicable declaration.
#
module Authorizable
  extend ActiveSupport::Concern

  included do
    rescue_from Gatekeeper::NotAuthorizedError, with: :deny_access
    class_attribute :_gatekeeper_declarations, default: []
    before_action :_enforce_gatekeeper
  end

  class_methods do
    def authorize(*roles, only: nil, except: nil)
      location = caller_locations(1, 1).first

      # Append without mutating parent class array
      self._gatekeeper_declarations = _gatekeeper_declarations + [{
        roles: Array(roles).map(&:to_sym),
        only: only&.then { |o| Array(o).map(&:to_sym) },
        except: except&.then { |e| Array(e).map(&:to_sym) }
      }]

      # Register for introspection
      Gatekeeper.registry.register(
        Gatekeeper::Permission.new(
          roles: roles,
          source: self,
          source_type: :controller,
          actions: only,
          file: location.path,
          line: location.lineno
        )
      )
    end
  end

  private

  def policy
    @policy ||= NewsroomPolicy.new(user: current_user, newsroom: Current.newsroom)
  end

  def _enforce_gatekeeper
    declarations = self.class._gatekeeper_declarations
    return if declarations.empty?

    action = action_name.to_sym

    applicable = declarations.select do |d|
      next false if d[:only] && !d[:only].include?(action)
      next false if d[:except] && d[:except].include?(action)
      true
    end

    return if applicable.empty?

    authorized = applicable.any? do |d|
      d[:roles].any? do |role|
        result = policy.send(role)
        unless result.is_a?(NewsroomPolicy::Role)
          raise ArgumentError, "authorize :#{role} must resolve to a NewsroomPolicy::Role, got #{result.class}"
        end
        result.authorized?
      end
    end

    raise Gatekeeper::NotAuthorizedError unless authorized
  end

  def deny_access
    redirect_to root_path, alert: "You are not authorized to access this page."
  end

  def require_feature!(name)
    return if Current.newsroom&.outlet&.features&.include?(name.to_s)
    redirect_to admin_root_path, alert: "This feature is not available."
  end
end
