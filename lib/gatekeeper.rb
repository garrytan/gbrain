# frozen_string_literal: true

module Gatekeeper
  class NotAuthorizedError < StandardError; end

  def self.registry
    @registry ||= Registry.new
  end

  # Force eager load so all authorize declarations are registered
  def self.permissions_for(*roles)
    Rails.application.eager_load! if defined?(Rails) && !Rails.application.config.eager_load
    registry.for(*roles)
  end
end

require_relative "gatekeeper/permission"
require_relative "gatekeeper/registry"
