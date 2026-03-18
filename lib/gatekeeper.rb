# frozen_string_literal: true

module Gatekeeper
  class NotAuthorizedError < StandardError; end
  class NoPolicyError < StandardError; end

  def self.registry
    @registry ||= Registry.new
  end

  def self.register(model, policy)
    registry.register(model, policy)
  end

  def self.policy_for(model_or_record)
    registry.policy_for(model_or_record)
  end
end

require_relative "gatekeeper/action"
require_relative "gatekeeper/policy"
require_relative "gatekeeper/registry"
require_relative "gatekeeper/model"
