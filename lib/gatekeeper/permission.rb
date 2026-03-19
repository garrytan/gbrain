# frozen_string_literal: true

class Gatekeeper::Permission
  attr_reader :roles, :source, :source_type, :actions, :file, :line

  def initialize(roles:, source:, source_type:, actions:, file:, line:)
    @roles = Set.new(Array(roles).map(&:to_sym)).freeze
    @source = source
    @source_type = source_type
    @actions = actions ? Array(actions).map(&:to_sym).freeze : nil
    @file = file
    @line = line
  end

  def for_role?(role)
    roles.include?(role.to_sym)
  end

  def applies_to_action?(action_name)
    actions.nil? || actions.include?(action_name.to_sym)
  end
end
